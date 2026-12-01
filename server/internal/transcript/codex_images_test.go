package transcript

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nwverse/persona/server/internal/proto"
)

// A Codex MCP call's pictures (a connector's, computer use's) become image items on the call's card, as a Claude tool
// result's do (#8484); a picture without data or type, or over what the apps keep, is left out.
func TestCodexMcpToolCallImages(t *testing.T) {
	big := strings.Repeat("A", maxImageLen+4)
	line := `{"timestamp":"2026-10-26T05:06:05.000Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"McpToolCall","id":"c2","server":"persona","tool":"example_frames","arguments":{"note":"n1"},"status":"completed","result":{"content":[` +
		`{"type":"text","text":"a video of 0:42"},{"type":"text","text":"[image 1 of 2] 00:01"},{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"},` +
		`{"type":"text","text":"[image 2 of 2] 00:30"},{"type":"image","data":"/9j/4AAQ","mimeType":"image/jpeg"},` +
		`{"type":"image","data":"","mimeType":"image/png"},{"type":"image","data":"AAAA","mimeType":"text/plain"},{"type":"image","data":"` + big + `","mimeType":"image/png"}],"isError":false}}}}`
	items := ParseLine(7, []byte(line), &Meta{Codex: true})
	var got []string
	for _, it := range items {
		got = append(got, it.Role+":"+it.Kind)
	}
	if want := "assistant:tool_use user:tool_result user:image user:image"; strings.Join(got, " ") != want {
		t.Fatalf("items %v, want %s", got, want)
	}
	res, a, b := items[1], items[2], items[3]
	if res.Text != "a video of 0:42\n[image 1 of 2] 00:01\n[image 2 of 2] 00:30" {
		t.Fatalf("result text %q", res.Text)
	}
	for _, im := range []proto.Item{a, b} {
		if im.ToolUseID != "c2" || im.Image == nil || im.ID == res.ID {
			t.Fatalf("image item %+v", im)
		}
	}
	if a.Image.Mime != "image/png" || a.Image.Data != "iVBORw0KGgo=" || b.Image.Mime != "image/jpeg" || a.ID == b.ID {
		t.Fatalf("images %+v %+v", a.Image, b.Image)
	}
}

// Codex's persisted thread queue snapshots localImage inputs into inline data URLs on UserMessage items.
// Verify both text+image and image-only messages render as user image items and survive lazy File.Full reloads.
func TestCodexUserMessageInlineImages(t *testing.T) {
	const tinyPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	big := strings.Repeat("A", maxImageLen+4)
	lines := []string{
		`{"timestamp":"2026-12-01T15:16:00.000Z","type":"session_meta","payload":{"id":"01a1","cwd":"/tmp","cli_version":"0.169.1"}}`,
		`{"timestamp":"2026-12-01T15:16:02.751Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[` +
			`{"type":"text","text":"怎么回事","text_elements":[]},` +
			`{"type":"image","image_url":"data:image/png;base64,` + tinyPNG + `"},` +
			`{"type":"image","image_url":"https://example.com/ignored.png"},` +
			`{"type":"image","image_url":"data:text/plain;base64,AAAA"},` +
			`{"type":"image","image_url":"data:image/jpeg;base64,` + big + `"}]}}}`,
		`{"timestamp":"2026-12-01T15:16:05.000Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u2","content":[` +
			`{"type":"image","url":"data:image/png;base64,` + tinyPNG + `"}]}}}`,
	}
	path := filepath.Join(t.TempDir(), "rollout-2026-12-01T23-16-00-01a1.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f := NewFile(path)
	fresh, err := f.Refresh()
	if err != nil {
		t.Fatal(err)
	}
	if len(fresh) != 3 {
		t.Fatalf("fresh items = %d (%+v), want 3", len(fresh), fresh)
	}
	if fresh[0].ID != "u1#0" || fresh[0].Role != "user" || fresh[0].Kind != proto.KindText || fresh[0].Text != "怎么回事" {
		t.Fatalf("fresh[0] = %+v", fresh[0])
	}
	if fresh[1].ID != "u1#1" || fresh[1].Role != "user" || fresh[1].Kind != proto.KindImage || fresh[1].ToolUseID != "" ||
		fresh[1].Image == nil || fresh[1].Image.Mime != "image/png" || fresh[1].Image.Data != tinyPNG {
		t.Fatalf("fresh[1] = %+v", fresh[1])
	}
	if fresh[2].ID != "u2#0" || fresh[2].Role != "user" || fresh[2].Kind != proto.KindImage || fresh[2].Image == nil || fresh[2].Image.Data != tinyPNG {
		t.Fatalf("fresh[2] = %+v", fresh[2])
	}

	page, _, _ := f.Page(0, 10)
	if len(page) != 3 || page[1].Image == nil || !page[1].Image.Lazy || page[1].Image.Data != "" || page[1].Image.Width != 1 || page[1].Image.Height != 1 {
		t.Fatalf("lazy page[1] = %+v", page[1])
	}
	full, err := f.Full("u1#1")
	if err != nil {
		t.Fatalf("Full(u1#1): %v", err)
	}
	if full.Image == nil || full.Image.Mime != "image/png" || full.Image.Data != tinyPNG {
		t.Fatalf("Full(u1#1) image = %+v", full.Image)
	}
}
