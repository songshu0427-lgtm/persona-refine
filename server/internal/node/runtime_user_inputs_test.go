package node

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"github.com/nwverse/persona/server/internal/proto"
)

func TestRuntimeUserInputsDrainsPagesAndDeduplicates(t *testing.T) {
	n := &Node{}
	calls := []int{}
	index, err := n.runtimeUserInputs(context.Background(), "synthetic", func(params any) (json.RawMessage, error) {
		p := params.(map[string]any)
		before, _ := p["before_seq"].(int)
		calls = append(calls, before)
		if p["lazy_images"] != true || p["limit"] != 500 {
			t.Fatalf("params %v", p)
		}
		items := []proto.Item{{ID: "input-b#0", Seq: 20, Role: "user", Kind: proto.KindText, Text: "Synthetic"}, {ID: "input-b#1", Seq: 20, Role: "user", Kind: proto.KindImage}}
		more := true
		if before == 20 {
			items = []proto.Item{{ID: "input-a#0", Seq: 5, Role: "user", Kind: proto.KindText, Text: "Synthetic", Queued: true}}
			more = false
		}
		out, e := json.Marshal(map[string]any{"items": items, "has_more": more, "history": "fixture-history"})
		return out, e
	})
	if err != nil {
		t.Fatal(err)
	}
	if index.Total != 2 || index.Inputs[0].Seq != 5 || !reflect.DeepEqual(calls, []int{0, 20}) {
		t.Fatalf("index %+v calls %v", index, calls)
	}
}

func TestRuntimeUserInputsRefusesPartialOrRewrittenTotals(t *testing.T) {
	for _, scenario := range []string{"empty", "stuck", "rewrite"} {
		t.Run(scenario, func(t *testing.T) {
			n := &Node{}
			calls := 0
			_, err := n.runtimeUserInputs(context.Background(), "synthetic", func(any) (json.RawMessage, error) {
				calls++
				history := "first"
				if scenario == "rewrite" && calls > 1 {
					history = "second"
				}
				items := []proto.Item{{ID: "input#0", Seq: 20, Role: "user", Kind: proto.KindText, Text: "Synthetic"}}
				if scenario == "empty" {
					items = nil
				}
				return json.Marshal(map[string]any{"items": items, "has_more": true, "history": history})
			})
			if err == nil {
				t.Fatal("incomplete index reported a total")
			}
		})
	}
}

func TestRuntimeUserInputsRetriesTransientHistoryChange(t *testing.T) {
	n := &Node{}
	calls := 0
	index, err := n.runtimeUserInputs(context.Background(), "synthetic", func(params any) (json.RawMessage, error) {
		calls++
		p := params.(map[string]any)
		before, _ := p["before_seq"].(int)
		// First attempt changes history between page 1 and page 2; second attempt stays coherent.
		if calls == 1 {
			return json.Marshal(map[string]any{
				"items":    []proto.Item{{ID: "u2#0", Seq: 20, Role: "user", Kind: proto.KindText, Text: "Second"}},
				"has_more": true,
				"history":  "live-1",
			})
		}
		if calls == 2 {
			return json.Marshal(map[string]any{
				"items":    []proto.Item{{ID: "u1#0", Seq: 5, Role: "user", Kind: proto.KindText, Text: "First"}},
				"has_more": false,
				"history":  "live-2",
			})
		}
		if before == 0 {
			return json.Marshal(map[string]any{
				"items":    []proto.Item{{ID: "u2#0", Seq: 20, Role: "user", Kind: proto.KindText, Text: "Second"}},
				"has_more": true,
				"history":  "live-2",
			})
		}
		return json.Marshal(map[string]any{
			"items":    []proto.Item{{ID: "u1#0", Seq: 5, Role: "user", Kind: proto.KindText, Text: "First"}},
			"has_more": false,
			"history":  "live-2",
		})
	})
	if err != nil {
		t.Fatalf("unexpected error after transient history bump: %v", err)
	}
	if index.Total != 2 || index.History != "live-2" || calls != 4 {
		t.Fatalf("got index %+v calls %d", index, calls)
	}
}

func TestRuntimeUserInputsToleratesLiveAndRevisionSuffixes(t *testing.T) {
	n := &Node{}
	calls := 0
	index, err := n.runtimeUserInputs(context.Background(), "synthetic", func(params any) (json.RawMessage, error) {
		calls++
		p := params.(map[string]any)
		before, _ := p["before_seq"].(int)
		if before == 0 {
			return json.Marshal(map[string]any{
				"items":    []proto.Item{{ID: "u2#0", Seq: 20, Role: "user", Kind: proto.KindText, Text: "Second"}},
				"has_more": true,
				"history":  "agy:123:full:live:4:12",
			})
		}
		return json.Marshal(map[string]any{
			"items":    []proto.Item{{ID: "u1#0", Seq: 5, Role: "user", Kind: proto.KindText, Text: "First"}},
			"has_more": false,
			"history":  "agy:123:full:revision:abc123:live:4:15",
		})
	})
	if err != nil {
		t.Fatalf("unexpected error across live/revision suffix bumps: %v", err)
	}
	if index.Total != 2 || calls != 2 {
		t.Fatalf("got index %+v calls %d", index, calls)
	}
}

func TestRuntimeUserInputsSingleRpcFastPath(t *testing.T) {
	n := &Node{}
	calls := 0
	index, err := n.runtimeUserInputs(context.Background(), "synthetic", func(params any) (json.RawMessage, error) {
		calls++
		p := params.(map[string]any)
		if p["user_inputs"] != true {
			t.Fatalf("expected user_inputs=true on first page, got %v", p)
		}
		return json.Marshal(map[string]any{
			"items": []proto.Item{
				{ID: "u1#0", Seq: 1, Role: "user", Kind: proto.KindText, Text: "First"},
				{ID: "u2#0", Seq: 50, Role: "user", Kind: proto.KindText, Text: "Second"},
			},
			"has_more": false,
			"history":  "agy:fast",
		})
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if calls != 1 || index.Total != 2 || index.History != "agy:fast" || index.Inputs[0].Seq != 1 || index.Inputs[1].Seq != 50 {
		t.Fatalf("got index %+v calls %d", index, calls)
	}
}
