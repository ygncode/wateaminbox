package manager

import (
	"bytes"
	"context"
	"log"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/ygncode-lab/whatsapp-web/services/orchestrator/internal/types"
)

// startTrackedTestWorker spawns a real child process and tracks it as a worker,
// so the health check exercises its actual liveness path rather than a stub.
func startTrackedTestWorker(t *testing.T, connectionID string) (*Manager, *exec.Cmd) {
	t.Helper()

	cmd := exec.Command("/bin/sleep", "30")
	require.NoError(t, cmd.Start())
	go func() { _ = cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill() })

	m := New(Config{HealthCheckInterval: 10 * time.Millisecond})
	m.ctx, m.cancel = context.WithCancel(context.Background())
	t.Cleanup(m.cancel)

	m.workers[connectionID] = &WorkerProcess{
		ID:           connectionID,
		LaunchID:     "launch-1",
		DesiredState: DesiredStateRunning,
		CompanyID:    "company",
		ConnectionID: connectionID,
		Status:       types.StatusConnected,
		PID:          cmd.Process.Pid,
		LastActivity: time.Now(),
	}
	return m, cmd
}

func processAlive(cmd *exec.Cmd) bool {
	return cmd.Process.Signal(os.Signal(syscall.Signal(0))) == nil
}

// The regression this guards: UpdateHeartbeat existed on the registry but had
// no caller anywhere, so last_heartbeat was written once by RegisterWorker and
// never again. A worker connected and serving traffic for fourteen hours still
// reported a fourteen-hour-old heartbeat, which is indistinguishable from an
// abandoned row, so anything alerting on heartbeat age fired permanently and
// told an operator nothing.
func TestHealthCheck_RecordsHeartbeatWhileProcessIsAlive(t *testing.T) {
	const id = "connection-a"
	m, _ := startTrackedTestWorker(t, id)

	var (
		mu       sync.Mutex
		recorded []string
	)
	m.recordWorkerHeartbeat = func(_ context.Context, connectionID, companyID, launchID string) (bool, error) {
		mu.Lock()
		defer mu.Unlock()
		recorded = append(recorded, connectionID)
		assert.Equal(t, "company", companyID)
		assert.Equal(t, "launch-1", launchID)
		return true, nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	m.wg.Add(1)
	go m.healthCheckWorker(ctx, id, m.workers[id].LaunchID)

	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(recorded) >= 2
	}, 2*time.Second, 10*time.Millisecond, "health check should record a heartbeat on every tick")

	cancel()
	m.wg.Wait()

	mu.Lock()
	defer mu.Unlock()
	for _, connectionID := range recorded {
		assert.Equal(t, id, connectionID, "heartbeat recorded against the wrong worker")
	}
}

// A bookkeeping write must never take down a worker that is running fine and
// holding a live WhatsApp session.
func TestHealthCheck_SurvivesHeartbeatWriteFailure(t *testing.T) {
	const id = "connection-a"
	m, cmd := startTrackedTestWorker(t, id)

	var (
		mu       sync.Mutex
		attempts int
	)
	m.recordWorkerHeartbeat = func(_ context.Context, _, _, _ string) (bool, error) {
		mu.Lock()
		defer mu.Unlock()
		attempts++
		return false, assert.AnError
	}

	ctx, cancel := context.WithCancel(context.Background())
	m.wg.Add(1)
	go m.healthCheckWorker(ctx, id, m.workers[id].LaunchID)

	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return attempts >= 3
	}, 2*time.Second, 10*time.Millisecond, "health check should keep running after a failed heartbeat write")

	cancel()
	m.wg.Wait()

	_, exists := m.GetWorkerStatus(id)
	assert.True(t, exists, "a failed bookkeeping write must not drop the worker")
	assert.True(t, processAlive(cmd), "a failed bookkeeping write must not stop the process")
}

func TestHealthCheckStopsWhenDurableLaunchChanges(t *testing.T) {
	const id = "connection-a"
	m, cmd := startTrackedTestWorker(t, id)
	m.recordWorkerHeartbeat = func(_ context.Context, _, _, _ string) (bool, error) {
		return false, nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	m.wg.Add(1)
	go func() {
		m.healthCheckWorker(ctx, id, m.workers[id].LaunchID)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("health check continued after durable launch changed")
	}
	assert.True(t, processAlive(cmd), "stale bookkeeping must not stop the current process")
}

// Nothing should be written for a worker the manager is no longer tracking.
func TestHealthCheck_StopsWithoutHeartbeatWhenWorkerRemoved(t *testing.T) {
	m := New(Config{HealthCheckInterval: 10 * time.Millisecond})
	m.ctx, m.cancel = context.WithCancel(context.Background())
	defer m.cancel()

	var (
		mu    sync.Mutex
		calls int
	)
	m.recordWorkerHeartbeat = func(_ context.Context, _, _, _ string) (bool, error) {
		mu.Lock()
		defer mu.Unlock()
		calls++
		return true, nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan struct{})
	m.wg.Add(1)
	go func() {
		m.healthCheckWorker(ctx, "connection-missing", "missing-launch")
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("health check did not exit for a worker that does not exist")
	}

	mu.Lock()
	defer mu.Unlock()
	assert.Zero(t, calls, "no heartbeat should be written for a worker that is not tracked")
}

// A deployment without persistence configured must still run its health checks.
func TestHealthCheck_RunsWithoutARegistry(t *testing.T) {
	const id = "connection-a"
	m, cmd := startTrackedTestWorker(t, id)
	require.Nil(t, m.recordWorkerHeartbeat, "no registry wired, so no heartbeat recorder")

	ctx, cancel := context.WithCancel(context.Background())
	m.wg.Add(1)
	go m.healthCheckWorker(ctx, id, m.workers[id].LaunchID)

	time.Sleep(100 * time.Millisecond)
	cancel()
	m.wg.Wait()

	_, exists := m.GetWorkerStatus(id)
	assert.True(t, exists, "worker should be untouched when there is nothing to record to")
	assert.True(t, processAlive(cmd), "process should be untouched when there is nothing to record to")
}

// Regression: the health check logged "has stale activity" for every healthy
// worker every interval once it had been up five minutes, because nothing on
// the WhatsApp traffic path updates LastActivity. Liveness is the PID check and
// the durable heartbeat; the health check must not report traffic it cannot see.
func TestHealthCheck_DoesNotLogStaleActivityForIdleLiveWorker(t *testing.T) {
	const id = "connection-a"
	m, _ := startTrackedTestWorker(t, id)
	m.mu.Lock()
	m.workers[id].LastActivity = time.Now().Add(-24 * time.Hour)
	m.mu.Unlock()

	var (
		mu    sync.Mutex
		beats int
	)
	m.recordWorkerHeartbeat = func(_ context.Context, _, _, _ string) (bool, error) {
		mu.Lock()
		defer mu.Unlock()
		beats++
		return true, nil
	}

	var buf safeBuffer
	previous := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(previous) })

	ctx, cancel := context.WithCancel(context.Background())
	m.wg.Add(1)
	go m.healthCheckWorker(ctx, id, m.workers[id].LaunchID)
	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return beats >= 3
	}, 2*time.Second, 10*time.Millisecond)
	cancel()
	m.wg.Wait()

	assert.NotContains(t, buf.String(), "stale activity")
}

type safeBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *safeBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *safeBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}
