package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/nwverse/persona/server/internal/i18n"
)

var (
	errDraftNotFound  = errors.New("task reply card not found")
	errDraftStale     = i18n.ErrEnglish("assistant-tasks.draft_changed")
	errDraftDismissed = i18n.ErrEnglish("assistant-tasks.draft_dismissed")
)

func cardDismissalID(it FeedItem) string {
	var b struct {
		ID string `json:"dismissal_id"`
	}
	_ = json.Unmarshal(it.Body, &b)
	return b.ID
}

func cardChangedAt(it FeedItem) *time.Time {
	var b struct {
		At *time.Time `json:"dismissal_updated_at"`
	}
	_ = json.Unmarshal(it.Body, &b)
	return b.At
}

func (s *Service) draftDecisionRoutes() {}

func (s *Service) decideDraft(context.Context, string, *string, string) (FeedItem, error) {
	return FeedItem{}, errDraftNotFound
}
