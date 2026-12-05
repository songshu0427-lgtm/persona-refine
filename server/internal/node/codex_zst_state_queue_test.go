package node

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/nwverse/persona/server/internal/proto"
)

func compressZst(t *testing.T, raw string) []byte {
	t.Helper()
	enc, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	return enc.EncodeAll([]byte(raw), nil)
}

func TestCodexZstRolloutReadersAndResolve(t *testing.T) {
	home := t.TempDir()
	now := time.Now()
	dir := filepath.Join(home, "sessions", now.Format("2006"), now.Format("01"), now.Format("02"))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "11111111-2222-4333-8444-555555555555"
	seg := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	plainPath := filepath.Join(dir, "rollout-"+now.Format("2006-01-02T15-04-05")+"-"+id+"_"+seg+".jsonl")
	zstPath := plainPath + ".zst"

	content := fmt.Sprintf(
		`{"timestamp":"2026-12-01T10:00:00Z","type":"session_meta","payload":{"id":%q,"cwd":"/repo/demo","originator":"Codex Desktop","source":"vscode","thread_source":"user"}}`+"\n"+
			`{"timestamp":"2026-12-01T10:00:01Z","type":"event_msg","payload":{"type":"task_started"}}`+"\n"+
			`{"timestamp":"2026-12-01T10:00:02Z","type":"event_msg","payload":{"type":"UserMessage","message":"hello from zst"}}`+"\n"+
			`{"timestamp":"2026-12-01T10:00:05Z","type":"event_msg","payload":{"type":"turn_aborted"}}`+"\n",
		id,
	)
	if err := os.WriteFile(zstPath, compressZst(t, content), 0o644); err != nil {
		t.Fatal(err)
	}

	if got := rolloutID(zstPath); got != id {
		t.Fatalf("rolloutID = %q, want %q", got, id)
	}
	if !codexContinuationPath(zstPath) {
		t.Fatalf("expected codexContinuationPath(%q) = true", zstPath)
	}
	resolved, err := resolveCodexRolloutPath(plainPath, nil)
	if err != nil || resolved != zstPath {
		t.Fatalf("resolveCodexRolloutPath = (%q, %v), want %q", resolved, err, zstPath)
	}
	s := withoutGoneRollout(codexSource{home: home, thread: id, path: plainPath}, nil)
	if s.path != zstPath {
		t.Fatalf("withoutGoneRollout path = %q, want %q", s.path, zstPath)
	}
	meta, whole := readRolloutMeta(zstPath)
	if !whole || meta.threadID != id || meta.cwd != "/repo/demo" {
		t.Fatalf("readRolloutMeta = (%+v, %v)", meta, whole)
	}
	orig := readCodexOrigin(zstPath)
	if !orig.desktop || !orig.userChat || orig.source != "vscode" || orig.sub || orig.exec {
		t.Fatalf("readCodexOrigin = %+v", orig)
	}
	st, err := os.Stat(zstPath)
	if err != nil {
		t.Fatal(err)
	}
	qm := readQuickMetaSince(zstPath, st, quickMeta{})
	if qm.cwd != "/repo/demo" {
		t.Fatalf("readQuickMetaSince cwd = %q, want /repo/demo", qm.cwd)
	}
	n := &Node{}
	if status := n.codexDesktopTurn(zstPath); status != proto.StatusDone {
		t.Fatalf("codexDesktopTurn = %q, want %q", status, proto.StatusDone)
	}
	v, ok := codexTurnMarks.Load(zstPath)
	if !ok || !v.(codexTurnMark).interrupted {
		t.Fatalf("expected interrupted=true in codexTurnMarks, got %+v (ok=%v)", v, ok)
	}
	// Corrupt .zst should negative-cache cleanly and re-read if rewritten.
	bad := filepath.Join(dir, "rollout-2026-12-01T10-00-00-bbbbbbbb-2222-4333-8444-555555555555.jsonl.zst")
	if err := os.WriteFile(bad, []byte("not-zstd"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := readCodexOrigin(bad); got.desktop {
		t.Fatalf("expected empty origin for corrupt zst, got %+v", got)
	}
	if _, cached := codexOrigins.Load(bad); !cached {
		t.Fatal("expected negative cache entry for corrupt zst")
	}
	// backgroundTasks skips compressed rollouts without scanning binary bytes.
	tasks, loop, goal, pending := n.backgroundTasks(zstPath)
	if len(tasks) != 0 || loop != nil || goal != nil || pending {
		t.Fatalf("expected empty backgroundTasks for .zst")
	}
}

func TestCodexDesktopChatStateDBFallbackWithoutThreadSource(t *testing.T) {
	sqlite, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 not installed")
	}
	home := t.TempDir()
	prevCLI := codexDesktopQueueCLI
	codexDesktopQueueCLI = func(string) string { return "/fake/codex" }
	t.Cleanup(func() { codexDesktopQueueCLI = prevCLI })

	// Minimal global state file so codexAppThreads reads state_5.sqlite.
	if err := os.WriteFile(filepath.Join(home, ".codex-global-state.json"), []byte(`{}`), 0o644); err != nil {
		t.Fatal(err)
	}

	activeID := "aaaaaaaa-1111-4222-8333-444444444444"
	archivedID := "bbbbbbbb-1111-4222-8333-444444444444"
	execID := "cccccccc-1111-4222-8333-444444444444"
	activePath := filepath.Join(home, "rollout-"+activeID+".jsonl")
	archivedPath := filepath.Join(home, "rollout-"+archivedID+".jsonl")
	execPath := filepath.Join(home, "rollout-"+execID+".jsonl")

	writeMeta := func(p, id, originator, source string) {
		line := fmt.Sprintf(`{"timestamp":"2026-11-03T00:00:00Z","type":"session_meta","payload":{"id":%q,"cwd":"/w","originator":%q,"source":%q}}`+"\n", id, originator, source)
		if err := os.WriteFile(p, []byte(line), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Missing thread_source and not listed in .codex-global-state.json.
	writeMeta(activePath, activeID, "Codex Desktop", "vscode")
	writeMeta(archivedPath, archivedID, "Codex Desktop", "vscode")
	writeMeta(execPath, execID, "Codex Desktop", "exec")

	db := filepath.Join(home, "state_5.sqlite")
	sql := fmt.Sprintf(`
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  rollout_path TEXT,
  name TEXT,
  title TEXT,
  cwd TEXT,
  source TEXT,
  originator TEXT,
  archived INTEGER DEFAULT 0,
  updated_at INTEGER,
  updated_at_ms INTEGER,
  model TEXT,
  reasoning_effort TEXT
);
INSERT INTO threads VALUES (%q, %q, '', 'Forked chat', '/w', 'vscode', 'Codex Desktop', 0, 1796000000, 1796000000000, '', '');
INSERT INTO threads VALUES (%q, %q, '', 'Archived chat', '/w', 'vscode', 'Codex Desktop', 1, 1796000000, 1796000000000, '', '');
INSERT INTO threads VALUES (%q, %q, '', 'Exec run', '/w', 'exec', 'Codex Desktop', 0, 1796000000, 1796000000000, '', '');
`, activeID, activePath, archivedID, archivedPath, execID, execPath)
	if out, err := exec.Command(sqlite, db, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 init failed: %v: %s", err, out)
	}

	if !codexDesktopChat(codexSource{home: home, thread: activeID, path: activePath}) {
		t.Fatal("expected unarchived state_5.sqlite Codex Desktop vscode chat without thread_source to be recognized")
	}
	if codexDesktopChat(codexSource{home: home, thread: archivedID, path: archivedPath}) {
		t.Fatal("expected archived chat to stay false")
	}
	if codexDesktopChat(codexSource{home: home, thread: execID, path: execPath}) {
		t.Fatal("expected exec run to stay false")
	}
}

func TestCodexNativeQueueReceiptLifecycleWithSQLite(t *testing.T) {
	sqlite, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 not installed")
	}
	home := t.TempDir()
	threadID := "dddddddd-1111-4222-8333-444444444444"
	clientID := "eeeeeeee-1111-4222-8333-444444444444"
	msgID := "msg-native-queue-1"
	db := filepath.Join(home, "queue_1.sqlite")
	payload := fmt.Sprintf(`{"UserInput":{"content":[{"type":"text","text":"queued follow-up"}],"client_id":%q}}`, clientID)
	sql := fmt.Sprintf(`
CREATE TABLE queued_items (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  payload TEXT NOT NULL
);
INSERT INTO queued_items VALUES ('item-1', '%s', '%s');
`, threadID, payload)
	if out, err := exec.Command(sqlite, db, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 queue init failed: %v: %s", err, out)
	}

	sendID := codexDesktopSendID{session: threadID, message: msgID}
	t.Cleanup(func() {
		codexDesktopQueue.mu.Lock()
		delete(codexDesktopQueue.states, sendID)
		codexDesktopQueue.mu.Unlock()
	})
	codexDesktopQueue.noteNativeQueued(sendID, codexSource{home: home, thread: threadID}, clientID)

	n := &Node{}
	snap := n.codexDesktopQueueSnapshot(threadID)
	if len(snap.Messages) != 1 || snap.Messages[0].ClientMsgID != msgID || snap.Messages[0].State != "queued" {
		t.Fatalf("expected queued receipt while in queue_1.sqlite, got %+v", snap.Messages)
	}

	// Simulate Codex Desktop dequeuing the message.
	if out, err := exec.Command(sqlite, db, `DELETE FROM queued_items WHERE id = 'item-1';`).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 delete failed: %v: %s", err, out)
	}
	snap = n.codexDesktopQueueSnapshot(threadID)
	if len(snap.Messages) != 1 || snap.Messages[0].State != "delivered" {
		t.Fatalf("expected delivered receipt after dequeue, got %+v", snap.Messages)
	}
}
