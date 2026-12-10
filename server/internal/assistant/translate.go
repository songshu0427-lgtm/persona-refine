package assistant

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/nwverse/persona/server/internal/apierr"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/i18n"
	"github.com/nwverse/persona/server/internal/prompts"
)

const (
	purposeTranslate     = "translate"
	translateBatch       = 30
	translateText        = 2000
	translateMessageText = 32000
	translateCacheMax    = 4000
)

type translateCache struct {
	mu sync.Mutex
	m  map[string]string
}

func (c *translateCache) get(k string) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.m[k]
	return v, ok
}

func (c *translateCache) put(k, v string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil || len(c.m) >= translateCacheMax {
		c.m = map[string]string{}
	}
	c.m[k] = v
}

func translateKey(parts ...string) string {
	sum := sha1.Sum([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:])
}

func (s *Service) translateFingerprint(ctx context.Context) (string, error) {
	return s.modelFingerprint(ctx, purposeTranslate)
}

func (s *Service) translateTexts(ctx context.Context, texts []string, target string) ([]string, error) {
	return s.translateTextsLimit(ctx, texts, target, translateText)
}

func (s *Service) translateTextsLimit(ctx context.Context, texts []string, target string, limit int) ([]string, error) {
	lang, ok := assistantwire.TranslateLanguages[target]
	if !ok {
		return nil, i18n.ErrEnglish("inbox-errors.translation_target", i18n.Args{"target": strconv.Quote(target)})
	}
	fingerprint, err := s.translateFingerprint(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]string, len(texts))
	source := make([]string, len(texts))
	var todo []int
	for i, t := range texts {
		if limit == translateText {
			t = strings.TrimSpace(t)
		}
		source[i] = t
		if strings.TrimSpace(t) == "" {
			continue
		}
		if v, ok := s.translations.get(translateKey("t", strconv.Itoa(limit), fingerprint, target, t)); ok {
			out[i] = v
		} else {
			todo = append(todo, i)
		}
	}
	if len(todo) == 0 {
		return out, nil
	}
	in := make([]string, len(todo))
	total := 0
	for j, i := range todo {
		in[j] = clip(source[i], limit)
		total += len([]rune(in[j]))
	}
	body, _ := json.Marshal(map[string]any{"texts": in})
	var res struct {
		Texts []string `json:"texts"`
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if err := s.purposeModel(purposeTranslate).JSONMax(cctx, prompts.RenderTranslateTexts(prompts.Translation{Language: answerLanguage(s.hello(ctx).Locale), Target: lang}), string(body), min(4000+total*3, 32000), &res); err != nil {
		return nil, err
	}
	if len(res.Texts) != len(in) {
		return nil, i18n.ErrEnglish("inbox-errors.translation_count", i18n.Args{"actual": len(res.Texts), "expected": len(in)})
	}
	for j, i := range todo {
		v := res.Texts[j]
		if limit == translateText {
			v = strings.TrimSpace(v)
		}
		out[i] = v
		if strings.TrimSpace(v) != "" {
			s.translations.put(translateKey("t", strconv.Itoa(limit), fingerprint, target, source[i]), v)
		}
	}
	return out, nil
}

func writeTranslateError(w http.ResponseWriter, err error) {
	var failure interface {
		error
		Code() string
		HTTPStatus() int
	}
	if errors.As(err, &failure) {
		apierr.WriteCode(w, failure.HTTPStatus(), failure.Code(), failure)
		return
	}
	apierr.Write(w, http.StatusBadGateway, err)
}

func (s *Service) translateRoutes() {
	s.handle("POST /api/v1/translate/message", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Text   string `json:"text"`
			Target string `json:"target"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || strings.TrimSpace(in.Text) == "" || utf8.RuneCountInString(in.Text) > translateMessageText {
			apierr.Write(w, http.StatusBadRequest, i18n.ErrEnglish("inbox-errors.translation_message_size", i18n.Args{"max": translateMessageText}))
			return
		}
		out, err := s.translateTextsLimit(r.Context(), []string{in.Text}, in.Target, translateMessageText)
		if err != nil {
			writeTranslateError(w, err)
			return
		}
		if strings.TrimSpace(out[0]) == "" {
			writeTranslateError(w, i18n.ErrEnglish("inbox-errors.translation_empty"))
			return
		}
		apierr.WriteJSON(w, map[string]string{"text": out[0]})
	})
	s.handle("POST /api/v1/translate", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Texts  []string `json:"texts"`
			Target string   `json:"target"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || len(in.Texts) == 0 || len(in.Texts) > translateBatch {
			apierr.Write(w, http.StatusBadRequest, i18n.ErrEnglish("inbox-errors.translation_batch", i18n.Args{"max": translateBatch}))
			return
		}
		out, err := s.translateTexts(r.Context(), in.Texts, in.Target)
		if err != nil {
			writeTranslateError(w, err)
			return
		}
		apierr.WriteJSON(w, map[string]any{"texts": out})
	})
}
