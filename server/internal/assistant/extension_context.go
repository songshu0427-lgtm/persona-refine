package assistant

import (
	"context"

	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/prompts"
)

// projectExtensionContext is what the extensions wrote for these projects, by slug.
func (s *Service) projectExtensionContext(ctx context.Context, slugs []string) map[string][]prompts.ExtensionContext {
	out := map[string][]prompts.ExtensionContext{}
	if len(slugs) == 0 {
		return out
	}
	var res assistantwire.ExtensionContextResult
	if err := s.appCall(ctx, AppPlugins, PluginsProjectContext, assistantwire.ProjectContextParams{Projects: slugs}, &res); err != nil {
		return out
	}
	for _, b := range res.Blocks {
		out[b.Project] = append(out[b.Project], prompts.ExtensionContext{Name: oneLine(b.Name), Text: b.Text})
	}
	return out
}
