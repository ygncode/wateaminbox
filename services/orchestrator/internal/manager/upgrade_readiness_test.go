package manager

import (
	"context"
	"errors"
	"regexp"
	"sync"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	sharednats "github.com/ygncode-lab/whatsapp-web/services/shared/nats"
)

const testReadinessToken = "test-readiness-token"

var (
	runtimeStatusTimeMu sync.Mutex
	runtimeStatusTime   time.Time
)

func runtimeStatus(company, connection, launch, version, status string) sharednats.WorkerRuntimeStatus {
	runtimeStatusTimeMu.Lock()
	timestamp := time.Now().UTC()
	if !timestamp.After(runtimeStatusTime) {
		timestamp = runtimeStatusTime.Add(time.Nanosecond)
	}
	runtimeStatusTime = timestamp
	runtimeStatusTimeMu.Unlock()
	signal := sharednats.WorkerRuntimeStatus{
		CompanyID: company, ConnectionID: connection, LaunchID: launch,
		ArtifactVersion: version, Status: status,
		Timestamp: timestamp.Format(time.RFC3339Nano),
	}
	signal.Signature, _ = sharednats.SignWorkerRuntimeStatus(signal, testReadinessToken)
	return signal
}

func TestWorkerReadinessRequiresProcessConnectedAndAuthenticatedForExactGeneration(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch-new", ArtifactVersion: "v2", readinessToken: testReadinessToken,
	}
	ready := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		ready <- manager.waitWorkerReady(ctx, "launch-new")
	}()

	// Every identity dimension and the per-launch HMAC fence stale/forged signals.
	forged := runtimeStatus("company", "connection", "launch-new", "v2", sharednats.WorkerRuntimeStatusProcessReady)
	forged.Signature, _ = sharednats.SignWorkerRuntimeStatus(forged, "other-launch-token")
	manager.RecordWorkerRuntimeStatus(forged)
	manager.RecordWorkerRuntimeStatus(runtimeStatus("other", "connection", "launch-new", "v2", sharednats.WorkerRuntimeStatusProcessReady))
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch-old", "v2", sharednats.WorkerRuntimeStatusAuthenticated))
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch-new", "v1", sharednats.WorkerRuntimeStatusConnected))
	select {
	case err := <-ready:
		t.Fatalf("stale readiness completed verification: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch-new", "v2", sharednats.WorkerRuntimeStatusProcessReady))
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch-new", "v2", sharednats.WorkerRuntimeStatusAuthenticated))
	select {
	case err := <-ready:
		t.Fatalf("authenticated without connected completed verification: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch-new", "v2", sharednats.WorkerRuntimeStatusConnected))
	require.NoError(t, <-ready)
}

func runtimeStatusAt(company, connection, launch, version, status string, timestamp time.Time, token string) sharednats.WorkerRuntimeStatus {
	signal := sharednats.WorkerRuntimeStatus{
		CompanyID: company, ConnectionID: connection, LaunchID: launch,
		ArtifactVersion: version, Status: status,
		Timestamp: timestamp.UTC().Format(time.RFC3339Nano),
	}
	signal.Signature, _ = sharednats.SignWorkerRuntimeStatus(signal, token)
	return signal
}

func TestWorkerReadinessRejectsStaleFutureReplayAndDisconnectReordering(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch",
		ArtifactVersion: "v2", readinessToken: testReadinessToken,
	}
	now := time.Now().UTC()
	manager.RecordWorkerRuntimeStatus(runtimeStatusAt("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusProcessReady, now.Add(-2*time.Minute), testReadinessToken))
	manager.RecordWorkerRuntimeStatus(runtimeStatusAt("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusProcessReady, now.Add(10*time.Second), testReadinessToken))
	worker, _ := manager.GetWorkerStatus("connection")
	assert.False(t, worker.ProcessReady, "stale/future signals must not mutate readiness")

	processReady := runtimeStatusAt("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusProcessReady, now.Add(time.Millisecond), testReadinessToken)
	connected := runtimeStatusAt("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusConnected, now.Add(2*time.Millisecond), testReadinessToken)
	authenticated := runtimeStatusAt("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusAuthenticated, now.Add(3*time.Millisecond), testReadinessToken)
	disconnected := runtimeStatusAt("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusDisconnected, now.Add(4*time.Millisecond), testReadinessToken)
	for _, signal := range []sharednats.WorkerRuntimeStatus{processReady, connected, authenticated} {
		manager.RecordWorkerRuntimeStatus(signal)
	}
	assert.True(t, manager.workerIsReady("connection", "company", "launch"))
	manager.RecordWorkerRuntimeStatus(disconnected)
	assert.False(t, manager.workerIsReady("connection", "company", "launch"))

	// Replays and out-of-order positive edges captured before the disconnect can
	// never restore readiness, even though every signature is valid.
	for _, signal := range []sharednats.WorkerRuntimeStatus{authenticated, connected, processReady, disconnected} {
		manager.RecordWorkerRuntimeStatus(signal)
	}
	assert.False(t, manager.workerIsReady("connection", "company", "launch"))

	for index, status := range []string{
		sharednats.WorkerRuntimeStatusProcessReady,
		sharednats.WorkerRuntimeStatusConnected,
		sharednats.WorkerRuntimeStatusAuthenticated,
	} {
		manager.RecordWorkerRuntimeStatus(runtimeStatusAt(
			"company", "connection", "launch", "v2", status,
			now.Add(time.Duration(5+index)*time.Millisecond), testReadinessToken,
		))
	}
	assert.True(t, manager.workerIsReady("connection", "company", "launch"))
}

func TestWorkerRuntimeEdgesUpdateAndPersistOperationalStatus(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch",
		ArtifactVersion: "v2", readinessToken: testReadinessToken,
		DesiredState: DesiredStateRunning, Status: "connecting",
	}
	var persisted []string
	manager.persistWorkerRuntimeStatus = func(
		_ context.Context,
		connectionID, companyID, launchID, status string,
	) error {
		assert.Equal(t, "connection", connectionID)
		assert.Equal(t, "company", companyID)
		assert.Equal(t, "launch", launchID)
		persisted = append(persisted, status)
		return nil
	}

	manager.RecordWorkerRuntimeStatus(runtimeStatus(
		"company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusConnected,
	))
	worker, _ := manager.GetWorkerStatus("connection")
	assert.Equal(t, "connected", worker.Status)
	assert.Equal(t, []string{"connected"}, persisted)

	manager.RecordWorkerRuntimeStatus(runtimeStatus(
		"company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusDisconnected,
	))
	worker, _ = manager.GetWorkerStatus("connection")
	assert.Equal(t, "disconnected", worker.Status)
	assert.Equal(t, []string{"connected", "disconnected"}, persisted)
}

func TestWorkerRuntimeHeartbeatRetriesFailedStatusPersistence(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch",
		ArtifactVersion: "v2", readinessToken: testReadinessToken,
		DesiredState: DesiredStateRunning, Status: "connecting",
	}
	attempts := 0
	manager.persistWorkerRuntimeStatus = func(context.Context, string, string, string, string) error {
		attempts++
		if attempts == 1 {
			return assert.AnError
		}
		return nil
	}

	for range 2 {
		manager.RecordWorkerRuntimeStatus(runtimeStatus(
			"company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusConnected,
		))
	}
	assert.Equal(t, 2, attempts)
}

func TestWorkerRuntimeEdgeCannotOverwriteLifecycleState(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch",
		ArtifactVersion: "v2", readinessToken: testReadinessToken,
		DesiredState: DesiredStateRunning, Status: WorkerStatusRecovering,
	}
	persisted := false
	manager.persistWorkerRuntimeStatus = func(context.Context, string, string, string, string) error {
		persisted = true
		return nil
	}

	manager.RecordWorkerRuntimeStatus(runtimeStatus(
		"company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusConnected,
	))
	worker, _ := manager.GetWorkerStatus("connection")
	assert.Equal(t, WorkerStatusRecovering, worker.Status)
	assert.False(t, persisted)
}

func TestWorkerReadinessTimestampFenceResetsForNewLaunchAndToken(t *testing.T) {
	manager := New(Config{})
	now := time.Now().UTC()
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "old-launch",
		ArtifactVersion: "v2", readinessToken: "old-token", LastRuntimeSignalAt: now,
	}
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "new-launch",
		ArtifactVersion: "v2", readinessToken: "new-token",
	}
	manager.RecordWorkerRuntimeStatus(runtimeStatusAt(
		"company", "connection", "new-launch", "v2",
		sharednats.WorkerRuntimeStatusProcessReady, now.Add(-30*time.Second), "new-token",
	))
	worker, _ := manager.GetWorkerStatus("connection")
	assert.True(t, worker.ProcessReady, "a new launch/token has an independent monotonic timeline")
}

func TestWorkerReadinessSignalsBeforeWaitAreNotLost(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch", ArtifactVersion: "v2", readinessToken: testReadinessToken,
	}
	for _, status := range []string{
		sharednats.WorkerRuntimeStatusProcessReady,
		sharednats.WorkerRuntimeStatusConnected,
		sharednats.WorkerRuntimeStatusAuthenticated,
	} {
		manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", status))
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	require.NoError(t, manager.waitWorkerReady(ctx, "launch"))
}

func TestRolloutGateSerializesLifecycleMutations(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "source",
		DesiredState: DesiredStateRunning, Status: "error",
	}
	manager.rolloutMu.Lock() // models committed intent handed to the runner
	result := make(chan error, 1)
	go func() {
		result <- manager.StopWorker(context.Background(), "company", "connection", "operator stop")
	}()
	select {
	case err := <-result:
		t.Fatalf("lifecycle mutation crossed active rollout gate: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	manager.rolloutMu.Unlock()
	require.NoError(t, <-result)
	_, exists := manager.GetWorkerStatus("connection")
	assert.False(t, exists)
}

func TestWorkerReadinessConcurrentDuplicateSignalsAreRaceSafe(t *testing.T) {
	manager := New(Config{})
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch", ArtifactVersion: "v2", readinessToken: testReadinessToken,
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- manager.waitWorkerReady(ctx, "launch") }()
	for _, status := range []string{
		sharednats.WorkerRuntimeStatusProcessReady,
		sharednats.WorkerRuntimeStatusConnected,
		sharednats.WorkerRuntimeStatusAuthenticated,
	} {
		manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", status))
	}
	assert.NoError(t, <-result, "readiness did not complete")

	var workers sync.WaitGroup
	for i := 0; i < 64; i++ {
		workers.Add(1)
		go func(index int) {
			defer workers.Done()
			statuses := []string{
				sharednats.WorkerRuntimeStatusProcessReady,
				sharednats.WorkerRuntimeStatusConnected,
				sharednats.WorkerRuntimeStatusAuthenticated,
			}
			manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", statuses[index%len(statuses)]))
		}(i)
	}
	workers.Wait()
}

func TestRecoverWorkerUpgradeOwnsWriterGateBeforeReturning(t *testing.T) {
	registry, mock := newMockRegistry(t)
	now := time.Now()
	batchColumns := []string{
		"id", "target_artifact_version", "target_artifact_sha256", "phase",
		"result", "last_error", "created_at", "updated_at", "completed_at",
	}
	itemColumns := []string{
		"id", "batch_id", "position", "company_id", "tenant_schema", "connection_id",
		"source_generation", "source_artifact_version", "source_artifact_sha256",
		"target_generation", "recovery_generation", "rollback_generation",
		"phase", "result", "last_error", "created_at", "updated_at", "completed_at",
	}
	mock.ExpectQuery(regexp.QuoteMeta("FROM worker_upgrade_batches WHERE completed_at IS NULL")).
		WillReturnRows(sqlmock.NewRows(batchColumns).AddRow(
			"batch", "v2", "target-digest", WorkerUpgradePhaseLaunch, "", "", now, now, nil,
		))
	mock.ExpectQuery(regexp.QuoteMeta("FROM worker_upgrade_items WHERE batch_id = $1::uuid ORDER BY position")).
		WithArgs("batch").
		WillReturnRows(sqlmock.NewRows(itemColumns).AddRow(
			"item", "batch", 0, "company", "tenant_company", "connection", "source",
			"v1", "source-digest", "", "", "", WorkerUpgradePhaseLaunch, "", "", now, now, nil,
		))
	// Recovery verifies each unfinished item is still owned by this node
	// before resuming; no durable row means nothing owns it elsewhere.
	mock.ExpectQuery(regexp.QuoteMeta("FROM worker_registry WHERE connection_id = $1")).
		WithArgs("connection").
		WillReturnRows(sqlmock.NewRows(workerRecordColumns))
	// The asynchronous runner blocks on this load while retaining rolloutMu.
	mock.ExpectQuery(regexp.QuoteMeta("FROM worker_upgrade_batches WHERE id = $1::uuid")).
		WithArgs("batch").WillDelayFor(100 * time.Millisecond).WillReturnError(assert.AnError)

	manager := New(Config{})
	manager.registry = registry
	manager.rolloutCtx = context.Background()
	require.NoError(t, manager.RecoverWorkerUpgrade(context.Background()))
	if manager.rolloutMu.TryRLock() {
		manager.rolloutMu.RUnlock()
		t.Fatal("recovery returned before synchronously acquiring rollout writer gate")
	}
	require.Eventually(t, func() bool {
		if !manager.rolloutMu.TryRLock() {
			return false
		}
		manager.rolloutMu.RUnlock()
		return true
	}, time.Second, 10*time.Millisecond)
	require.NoError(t, mock.ExpectationsWereMet())
}

// resetRecorder captures the durable restart-budget resets a readiness chain
// triggers, standing in for the registry so the path runs without a database.
type resetRecorder struct {
	mu    sync.Mutex
	calls [][3]string
	err   error
}

func (r *resetRecorder) reset(_ context.Context, connectionID, companyID, launchID string) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, [3]string{connectionID, companyID, launchID})
	return r.err == nil, r.err
}

func (r *resetRecorder) recorded() [][3]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([][3]string(nil), r.calls...)
}

// completeReadinessChain drives the three signals that make a generation ready.
func completeReadinessChain(manager *Manager, company, connection, launch, version string) {
	for _, status := range []string{
		sharednats.WorkerRuntimeStatusProcessReady,
		sharednats.WorkerRuntimeStatusConnected,
		sharednats.WorkerRuntimeStatusAuthenticated,
	} {
		manager.RecordWorkerRuntimeStatus(runtimeStatus(company, connection, launch, version, status))
	}
}

func readyManager(t *testing.T, restartCount int) (*Manager, *resetRecorder) {
	t.Helper()
	manager := New(Config{})
	recorder := &resetRecorder{}
	manager.resetWorkerRestartCount = recorder.reset
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch",
		ArtifactVersion: "v2", RestartCount: restartCount, readinessToken: testReadinessToken,
	}
	return manager, recorder
}

func TestFullReadinessClearsTheRestartBudget(t *testing.T) {
	manager, recorder := readyManager(t, 4)

	completeReadinessChain(manager, "company", "connection", "launch", "v2")

	worker, ok := manager.GetWorkerStatus("connection")
	require.True(t, ok)
	assert.Equal(t, 0, worker.RestartCount, "a fully ready generation keeps no spent budget")
	assert.Equal(
		t,
		[][3]string{{"connection", "company", "launch"}},
		recorder.recorded(),
		"the durable reset names the exact generation, once",
	)
}

func TestReadinessWithNoSpentBudgetSkipsTheDurableReset(t *testing.T) {
	manager, recorder := readyManager(t, 0)

	completeReadinessChain(manager, "company", "connection", "launch", "v2")
	// A steady connection re-announcing readiness must stay free.
	completeReadinessChain(manager, "company", "connection", "launch", "v2")

	assert.Empty(t, recorder.recorded(), "an unspent budget needs no database round trip")
}

func TestPartialReadinessLeavesTheRestartBudgetAlone(t *testing.T) {
	manager, recorder := readyManager(t, 4)

	// Connected and authenticated, but the process never reported ready: the
	// chain is incomplete, so nothing has been proven about this generation.
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusConnected))
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusAuthenticated))

	worker, ok := manager.GetWorkerStatus("connection")
	require.True(t, ok)
	assert.Equal(t, 4, worker.RestartCount)
	assert.Empty(t, recorder.recorded())
}

func TestSupersededGenerationCannotClearTheRestartBudget(t *testing.T) {
	manager, recorder := readyManager(t, 4)

	// Every signal carries a launch ID the manager no longer owns.
	completeReadinessChain(manager, "company", "connection", "launch-old", "v2")

	worker, ok := manager.GetWorkerStatus("connection")
	require.True(t, ok)
	assert.Equal(t, 4, worker.RestartCount, "a stale generation must not refill a live budget")
	assert.Empty(t, recorder.recorded())
}

func TestRestartBudgetResetSurvivesARegistryFailure(t *testing.T) {
	manager, recorder := readyManager(t, 4)
	recorder.err = errors.New("registry unavailable")

	completeReadinessChain(manager, "company", "connection", "launch", "v2")

	worker, ok := manager.GetWorkerStatus("connection")
	require.True(t, ok)
	assert.Equal(t, 0, worker.RestartCount, "the worker is healthy whatever the registry says")
	assert.Len(t, recorder.recorded(), 1)
	assert.True(t, worker.ProcessReady && worker.RuntimeConnected && worker.Authenticated,
		"a bookkeeping failure must not break the readiness chain")
}

func TestRestartBudgetIsClearedAgainAfterAReconnect(t *testing.T) {
	manager, recorder := readyManager(t, 2)

	completeReadinessChain(manager, "company", "connection", "launch", "v2")
	// A drop invalidates the chain; the next crash spends budget again.
	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusDisconnected))
	manager.mu.Lock()
	manager.workers["connection"].RestartCount = 3
	manager.mu.Unlock()
	completeReadinessChain(manager, "company", "connection", "launch", "v2")

	worker, ok := manager.GetWorkerStatus("connection")
	require.True(t, ok)
	assert.Equal(t, 0, worker.RestartCount)
	assert.Len(t, recorder.recorded(), 2, "each recovery to full readiness clears the budget")
}

func TestVerifiedRuntimeStatusRefreshesLastActivity(t *testing.T) {
	manager := New(Config{})
	old := time.Now().Add(-time.Hour)
	manager.workers["connection"] = &WorkerProcess{
		CompanyID: "company", ConnectionID: "connection", LaunchID: "launch",
		ArtifactVersion: "v2", readinessToken: testReadinessToken, LastActivity: old,
	}

	forged := runtimeStatus("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusProcessReady)
	forged.Signature, _ = sharednats.SignWorkerRuntimeStatus(forged, "other-launch-token")
	manager.RecordWorkerRuntimeStatus(forged)
	worker, _ := manager.GetWorkerStatus("connection")
	assert.Equal(t, old, worker.LastActivity, "an unverified signal must not count as activity")

	manager.RecordWorkerRuntimeStatus(runtimeStatus("company", "connection", "launch", "v2", sharednats.WorkerRuntimeStatusProcessReady))
	worker, _ = manager.GetWorkerStatus("connection")
	assert.True(t, worker.LastActivity.After(old), "a verified signal is worker activity")
}
