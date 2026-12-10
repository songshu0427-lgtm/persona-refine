package assistant

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/nwverse/persona/server/internal/ai"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/proto"
	"github.com/nwverse/persona/server/internal/rpc"
)

const (
	signedInProfile  = "legacy"
	promptSourceUser = "user"
)

func (s *Service) startSignedIn(ctx context.Context, p StartParams) (proto.Session, error) {
	p.ConfigDir = signedInProfile
	sess, err := s.start(ctx, p)
	if nodeOutdated(err) || profileRefused(err) {
		p.ConfigDir = ""
		return s.start(ctx, p)
	}
	return sess, err
}

// cardLocks serializes per-item mutations across concurrent callers.
type cardLocks struct {
	mu sync.Mutex
	m  map[string]*cardLock
}

type cardLock struct {
	mu sync.Mutex
	n  int
}

func (c *cardLocks) acquire(id string) {
	c.mu.Lock()
	if c.m == nil {
		c.m = map[string]*cardLock{}
	}
	l := c.m[id]
	if l == nil {
		l = &cardLock{}
		c.m[id] = l
	}
	l.n++
	c.mu.Unlock()
	l.mu.Lock()
}

func (c *cardLocks) release(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	l := c.m[id]
	l.mu.Unlock()
	if l.n--; l.n == 0 {
		delete(c.m, id)
	}
}

func clipRunesTo(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

func nodeOutdated(err error) bool {
	var re *rpc.Error
	return errors.As(err, &re) && re.Code == proto.CodeNodeOutdated
}

func profileRefused(err error) bool {
	return err != nil && strings.Contains(err.Error(), assistantwire.ConfigDirClaudeOnly)
}

func spaceOf(proto.Session) string { return "" }

func validSpace(space string) bool { return space == "" }

func (s *Service) spaceCwd(d Device, _ string) string { return s.assistantCwd(d) }

func clipBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[:n]
	for len(s) > 0 && !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s
}

// modelPaused: the model's connection is held; quota: its quota is used up (rather than busy).
func modelPaused(err error) (paused, quota bool) {
	var p *ai.PausedError
	if !errors.As(err, &p) {
		return false, false
	}
	return true, p.Reason == ai.ReasonQuota
}

func ownerAliases(in []string) []string {
	out := []string{}
	for _, v := range in {
		if v = strings.TrimSpace(v); v != "" && !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out
}

// replyInDoubt: the reply may have gone out though no answer said so.
func replyInDoubt(err error) bool {
	var re *rpc.Error
	return errors.Is(err, rpc.ErrDropped) || errors.Is(err, context.DeadlineExceeded) ||
		errors.As(err, &re) && re.Code == assistantwire.CodeAssistantInDoubt
}

// unknownMethod: a node answered that it does not know the method (an older node).
func unknownMethod(err error) bool {
	return err != nil && strings.Contains(err.Error(), "unknown method")
}
