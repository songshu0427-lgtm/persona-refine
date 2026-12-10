package assistant

import (
	"context"
	"slices"
)

var outwardOrigins = []string{OriginInbox, OriginLarkAgent, OriginExtension}

func (s *Service) outwardReader(ctx context.Context, machine, session string) bool {
	if session == "" {
		return false
	}
	b := &s.origins
	b.mu.Lock()
	if !s.originsLocked(ctx) {
		b.mu.Unlock()
		return true
	}
	o := b.m[session]
	b.mu.Unlock()
	if o != nil {
		return slices.Contains(outwardOrigins, o.Origin) || o.Ext != ""
	}
	return s.assistantStarting(machine)
}

func (s *Service) assistantStarting(machine string) bool {
	if machine == "" {
		return false
	}
	if s.devs != nil {
		machine = s.devs.Canonical(machine)
	}
	b := &s.startingAssistants
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.machines[machine] > 0
}

type outwardReaderKey struct{}

func withOutwardReader(ctx context.Context) context.Context {
	return context.WithValue(ctx, outwardReaderKey{}, true)
}

func isOutwardReader(ctx context.Context) bool {
	v, _ := ctx.Value(outwardReaderKey{}).(bool)
	return v
}

func outwardText(_ bool, text string) string { return text }
