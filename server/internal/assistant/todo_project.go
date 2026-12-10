package assistant

import (
	"context"
	"strings"

	"github.com/nwverse/persona/server/internal/db"
)

func (s *Service) todoProject(_ context.Context, name string) (string, error) {
	return strings.TrimSpace(name), nil
}

func (s *Service) setTodoProject(ctx context.Context, project *string, e *db.TodoEdit) error {
	if project == nil {
		return nil
	}
	slug, err := s.todoProject(ctx, *project)
	if err != nil {
		return err
	}
	e.Project = &slug
	return nil
}
