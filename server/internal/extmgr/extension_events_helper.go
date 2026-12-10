package extmgr

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/rpc"
)

type extensionNotice struct {
	topic   string
	payload map[string]any
	changed *assistantwire.TodoChangedEvent
}

type extensionEvents struct {
	mu      sync.Mutex
	running bool
	dropped bool
	pending []extensionNotice
}

const extensionEventLimit = 512

func (ps *extensions) queueOn(q *extensionEvents, n extensionNotice) {
	if ps == nil {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if n.changed != nil {
		for i, old := range q.pending {
			if old.changed == nil || old.changed.ID != n.changed.ID {
				continue
			}
			if merged, keep := assistantwire.MergeTodoChanged(*old.changed, *n.changed); keep {
				q.pending[i] = changedNotice(merged)
			} else {
				q.pending = slices.Delete(q.pending, i, i+1)
			}
			return
		}
	}
	if len(q.pending) >= extensionEventLimit {
		q.pending = q.pending[1:]
		if !q.dropped {
			q.dropped = true
			if ps.h != nil {
				ps.h.logf("extensions: events to them are behind: the oldest of %d waiting is dropped (%s)", extensionEventLimit, n.topic)
			}
		}
	}
	q.pending = append(q.pending, n)
	if !q.running {
		q.running = true
		go ps.sendEvents(q)
	}
}

func (ps *extensions) sendEvents(q *extensionEvents) {
	for {
		q.mu.Lock()
		if len(q.pending) == 0 {
			q.running = false
			q.dropped = false
			q.mu.Unlock()
			return
		}
		n := q.pending[0]
		q.pending = q.pending[1:]
		q.mu.Unlock()
		ps.emit(n.topic, n.payload)
	}
}

// kbAsk is a generic call to the assistant process with assistant_offline RPC error mapping.
func (h *Manager) kbAsk(ctx context.Context, method string, params, out any) error {
	err := h.callAssistant(ctx, method, params, out)
	if errors.Is(err, errAssistantOffline) {
		return &rpc.Error{Code: assistantwire.CodeAssistantOffline, Message: err.Error()}
	}
	return err
}

func pruneMedia(dir string, most int64) {
	type kept struct {
		path string
		size int64
		at   time.Time
	}
	var all []kept
	var total int64
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			all = append(all, kept{p, info.Size(), info.ModTime()})
			total += info.Size()
		}
		return nil
	})
	if total <= most {
		return
	}
	slices.SortFunc(all, func(a, b kept) int { return a.at.Compare(b.at) })
	for _, k := range all {
		if total <= most {
			return
		}
		if os.Remove(k.path) == nil {
			total -= k.size
		}
	}
}
