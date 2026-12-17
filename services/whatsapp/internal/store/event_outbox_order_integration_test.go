package store

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	natsClient "github.com/ygncode-lab/whatsapp-web/services/whatsapp/internal/nats"
)

// The replay poll must return a backlog oldest first (created_at, then
// event_id) and must read it from worker_event_outbox_unpublished_idx instead
// of sorting every unpublished row of the connection on each poll.
func TestListPendingEventsOrderAndIndexWithPostgres(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to a migrated disposable database")
	}
	parsed, err := url.Parse(dsn)
	require.NoError(t, err)
	q := parsed.Query()
	q.Set("search_path", "whatsapp_sessions")
	parsed.RawQuery = q.Encode()
	conn, err := sql.Open("postgres", parsed.String())
	require.NoError(t, err)
	defer conn.Close()
	conn.SetMaxOpenConns(1)
	container := &PGContainer{db: conn, connectionID: uuid.NewString()}
	ctx := context.Background()
	defer conn.Exec("DELETE FROM worker_event_outbox WHERE connection_id=$1", container.connectionID)

	// Rows sharing one created_at must come back in event_id order; a later
	// created_at must follow regardless of its id.
	_, err = conn.Exec(`
		INSERT INTO worker_event_outbox (connection_id, event_id, subject, payload, created_at)
		SELECT $1::uuid, gen_random_uuid(), 'WHATSAPP.events.c.s.message', '{}',
		       timestamptz '2026-01-01' + (g / 50) * interval '1 second'
		FROM generate_series(1, 2000) AS g`, container.connectionID)
	require.NoError(t, err)
	_, err = conn.Exec("ANALYZE worker_event_outbox")
	require.NoError(t, err)

	var want []string
	rows, err := conn.Query(`SELECT event_id::text FROM worker_event_outbox
		WHERE connection_id = $1 AND published_at IS NULL
		ORDER BY created_at, event_id::text LIMIT 100`, container.connectionID)
	require.NoError(t, err)
	for rows.Next() {
		var id string
		require.NoError(t, rows.Scan(&id))
		want = append(want, id)
	}
	require.NoError(t, rows.Err())
	rows.Close()

	got, err := container.ListPendingEvents(ctx, 100)
	require.NoError(t, err)
	ids := make([]string, len(got))
	for i, event := range got {
		ids[i] = event.ID
	}
	require.Equal(t, want, ids)

	// Plan check on the exact production statement.
	plan, err := conn.Query(`EXPLAIN SELECT event_id::text, subject, payload
		FROM worker_event_outbox
		WHERE connection_id = $1 AND published_at IS NULL
		ORDER BY worker_event_outbox.created_at ASC, worker_event_outbox.event_id ASC
		LIMIT $2`, container.connectionID, 100)
	require.NoError(t, err)
	var lines []string
	for plan.Next() {
		var line string
		require.NoError(t, plan.Scan(&line))
		lines = append(lines, line)
	}
	plan.Close()
	text := strings.Join(lines, "\n")
	require.Contains(t, text, "worker_event_outbox_unpublished_idx", text)
	require.NotContains(t, text, "Sort", text)

	// Published rows are excluded, as before.
	require.NoError(t, container.MarkEventPublished(ctx, ids[0]))
	got, err = container.ListPendingEvents(ctx, 1)
	require.NoError(t, err)
	require.Equal(t, []natsClient.PendingEvent{{ID: ids[1], Subject: got[0].Subject, Payload: got[0].Payload}}, got)
}
