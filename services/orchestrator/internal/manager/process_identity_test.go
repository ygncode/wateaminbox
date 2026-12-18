package manager

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/ygncode-lab/whatsapp-web/services/orchestrator/internal/types"
)

func startRecoveredTestWorker(t *testing.T) (*exec.Cmd, *Manager) {
	t.Helper()
	cmd := exec.Command("/bin/sleep", "30")
	cmd.Env = append(os.Environ(), "COMPANY_ID=company", "CONNECTION_ID=recovered")
	require.NoError(t, cmd.Start())
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	go func() { _ = cmd.Wait() }()

	m := New(Config{WhatsAppBinaryPath: "/bin/sleep"})
	m.ctx, m.cancel = context.WithCancel(context.Background())
	m.workers["recovered"] = &WorkerProcess{
		ID:           "recovered",
		CompanyID:    "company",
		ConnectionID: "recovered",
		Status:       types.StatusConnected,
		PID:          cmd.Process.Pid,
	}
	waitForRecognisedWorker(t, m, cmd.Process.Pid, "company", "recovered")
	return cmd, m
}

// waitForRecognisedWorker blocks until the identity check accepts pid as the
// worker for companyID/connectionID.
//
// cmd.Start returning does not mean the child is fully visible as the new
// program: until the kernel has finished the exec, /proc/<pid>/exe can still
// name the test binary and /proc/<pid>/environ can still be empty. A fixture
// that registers the PID as a recovered worker and stops it immediately can
// therefore race the exec, and the fail-closed identity check correctly refuses
// it as a reused PID. Recovered production workers were started long before,
// so wait for that same precondition instead of racing the fixture.
func waitForRecognisedWorker(t *testing.T, m *Manager, pid int, companyID, connectionID string) {
	t.Helper()
	require.Eventually(t, func() bool {
		matches, err := m.isExpectedWorkerProcess(pid, companyID, connectionID)
		return err == nil && matches
	}, 5*time.Second, 5*time.Millisecond,
		"worker %s (PID %d) never became recognisable after exec", connectionID, pid)
}

func TestStopWorker_RecoveredProcess(t *testing.T) {
	cmd, m := startRecoveredTestWorker(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	require.NoError(t, m.StopWorker(ctx, "company", "recovered", "test disconnect"))
	_, exists := m.GetWorkerStatus("recovered")
	assert.False(t, exists)
	assert.False(t, alive(cmd), "the recovered worker should have been stopped")
}

func TestStopWorker_RefusesReusedPID(t *testing.T) {
	m := New(Config{WhatsAppBinaryPath: "/definitely/not-the-test-process"})
	m.workers["recovered"] = &WorkerProcess{
		ID:           "recovered",
		CompanyID:    "company",
		ConnectionID: "recovered",
		PID:          os.Getpid(),
	}

	err := m.StopWorker(context.Background(), "company", "recovered", "test")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "refusing to signal reused PID")
	_, exists := m.GetWorkerStatus("recovered")
	assert.True(t, exists)
}

func TestStopWorkerRefusesDifferentConnectionUsingSameBinary(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "30")
	cmd.Env = append(os.Environ(), "COMPANY_ID=other-company", "CONNECTION_ID=other-connection")
	require.NoError(t, cmd.Start())
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})

	m := New(Config{WhatsAppBinaryPath: "/bin/sleep"})
	m.workers["recovered"] = &WorkerProcess{
		ID: "recovered", CompanyID: "company", ConnectionID: "recovered",
		PID: cmd.Process.Pid, Status: types.StatusConnected,
	}

	err := m.StopWorker(context.Background(), "company", "recovered", "test")
	require.ErrorContains(t, err, "refusing to signal reused PID")
	assert.NoError(t, cmd.Process.Signal(syscall.Signal(0)), "unrelated worker must remain alive")
}
