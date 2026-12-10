package transcript

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
	"github.com/nwverse/persona/server/internal/proto"
)

func TestFileReadsCompressedZstCodexRollout(t *testing.T) {
	lines := strings.Join([]string{
		`{"timestamp":"2026-11-13T16:05:52.511Z","type":"session_meta","payload":{"id":"01a1d5a8-80f8-7f93-8ccf-7c0e169a32be","cwd":"/work/demo","originator":"Codex Desktop","source":{"subagent":{"thread_spawn":{"parent_thread_id":"01a1d2fa-33c7-70a2-bc21-64cc03c79a33","depth":1,"agent_nickname":"Newton"}}},"thread_source":"subagent","agent_nickname":"Newton"}}`,
		`{"timestamp":"2026-11-13T16:05:53.000Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}`,
		`{"timestamp":"2026-11-13T16:05:53.100Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"Check pipeline status"}]}}}`,
		`{"timestamp":"2026-11-13T16:06:10.000Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a1","content":[{"type":"Text","text":"All jobs running normally."}]}}}`,
		`{"timestamp":"2026-11-13T16:06:11.000Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1","duration_ms":18000}}`,
	}, "\n") + "\n"

	enc, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()

	path := filepath.Join(t.TempDir(), "rollout-2026-11-14T00-05-52-01a1d5a8-80f8-7f93-8ccf-7c0e169a32be.jsonl.zst")
	if err := os.WriteFile(path, enc.EncodeAll([]byte(lines), nil), 0o600); err != nil {
		t.Fatal(err)
	}

	f := NewFile(path)
	fresh, span, err := f.RefreshSpan()
	if err != nil {
		t.Fatalf("RefreshSpan(.zst): %v", err)
	}
	if span.To != 5 {
		t.Fatalf("span.To = %d, want 5", span.To)
	}
	var gotUser, gotAsst bool
	for _, it := range fresh {
		if it.Kind == proto.KindText && it.Role == "user" && strings.Contains(it.Text, "Check pipeline status") {
			gotUser = true
		}
		if it.Kind == proto.KindText && it.Role == "assistant" && strings.Contains(it.Text, "All jobs running normally.") {
			gotAsst = true
		}
	}
	if !gotUser || !gotAsst {
		t.Fatalf("expected user & assistant items from .zst rollout, got %+v", fresh)
	}
	if f.Changed() {
		t.Fatal("Changed() = true after reading unchanged .zst file")
	}
	items, _, _ := f.PageTurns(0, 5, 100)
	if len(items) < 2 {
		t.Fatalf("PageTurns returned %d items, want >= 2", len(items))
	}
	if got := f.Meta(); !got.Codex || got.Cwd != "/work/demo" {
		t.Fatalf("Meta = %+v, want Codex=true Cwd=/work/demo", got)
	}
}
