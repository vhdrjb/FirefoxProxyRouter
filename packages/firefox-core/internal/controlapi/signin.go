package controlapi

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/fxa"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/guardian"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/logx"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/proxy"
)

const (
	signInTimeout   = 15 * time.Minute
	signInRetention = 10 * time.Minute
	maxCodeAttempts = 5
)

const (
	StepWorking     = "starting"
	StepEmailCode   = "email_code"
	StepTOTP        = "totp"
	StepUnblockCode = "unblock_code"
	StepCaptcha     = "captcha"
	StepCompleted   = "completed"
	StepFailed      = "failed"
)

type SignInSessionView struct {
	SessionID       string    `json:"sessionId"`
	Email           string    `json:"email"`
	State           string    `json:"state"`
	PromptMessage   string    `json:"promptMessage,omitempty"`
	CaptchaImageURL string    `json:"captchaImageUrl,omitempty"`
	AccountID       string    `json:"accountId,omitempty"`
	ErrorMessage    string    `json:"errorMessage,omitempty"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type signInFlow struct {
	mu           sync.Mutex
	view         SignInSessionView
	sessionToken string
	input        chan string
	cancel       context.CancelFunc
}

type SignInRunnerFunc func(ctx context.Context, email, password string, ask func(state, prompt, captcha, errText string) (string, error)) (string, error)

type signInRegistry struct {
	server *Server
	mu     sync.Mutex
	flows  map[string]*signInFlow
	runner SignInRunnerFunc
}

func newSignInRegistry(srv *Server) *signInRegistry {
	r := &signInRegistry{
		server: srv,
		flows:  make(map[string]*signInFlow),
	}
	r.runner = r.defaultRun
	return r
}

func (r *signInRegistry) Start(email, password string) (SignInSessionView, error) {
	email = fxa.NormalizeEmail(email)
	if email == "" || password == "" {
		return SignInSessionView{}, errors.New("email and password are required")
	}

	var idBytes [12]byte
	if _, err := rand.Read(idBytes[:]); err != nil {
		return SignInSessionView{}, err
	}
	now := time.Now().UTC()
	ctx, cancel := context.WithTimeout(context.Background(), signInTimeout)
	flow := &signInFlow{
		view: SignInSessionView{
			SessionID:     hex.EncodeToString(idBytes[:]),
			Email:         email,
			State:         StepWorking,
			PromptMessage: "Authenticating with Firefox Accounts...",
			CreatedAt:     now,
			UpdatedAt:     now,
		},
		input:  make(chan string),
		cancel: cancel,
	}

	r.mu.Lock()
	r.pruneLocked()
	r.flows[flow.view.SessionID] = flow
	runner := r.runner
	r.mu.Unlock()

	go func() {
		defer cancel()
		acctID, err := runner(flow.withContext(ctx), email, password, func(state, prompt, captcha, errText string) (string, error) {
			return flow.ask(ctx, state, prompt, captcha, errText)
		})
		flow.finish(acctID, err)
	}()

	return flow.snapshot(), nil
}

func (r *signInRegistry) Get(sessionID string) (SignInSessionView, bool) {
	r.mu.Lock()
	f, ok := r.flows[sessionID]
	r.mu.Unlock()
	if !ok {
		return SignInSessionView{}, false
	}
	return f.snapshot(), true
}

// List returns every non-completed sign-in session plus recently finished
// sessions so the Panel can always surface in-flight / awaiting-code accounts,
// even after a modal is closed or the browser is refreshed.
func (r *signInRegistry) List() []SignInSessionView {
	r.mu.Lock()
	defer r.mu.Unlock()

	now := time.Now().UTC()
	views := make([]SignInSessionView, 0, len(r.flows))
	for _, f := range r.flows {
		snap := f.snapshot()
		if snap.State == StepCompleted && now.Sub(snap.UpdatedAt) > signInRetention {
			continue
		}
		if snap.CreatedAt.IsZero() {
			snap.CreatedAt = snap.UpdatedAt
		}
		views = append(views, snap)
	}

	sort.Slice(views, func(i, j int) bool {
		return views[i].UpdatedAt.After(views[j].UpdatedAt)
	})
	return views
}

func (r *signInRegistry) Verify(sessionID, code string) (SignInSessionView, error) {
	r.mu.Lock()
	f, ok := r.flows[sessionID]
	r.mu.Unlock()
	if !ok {
		return SignInSessionView{}, errors.New("sign-in session not found")
	}
	if err := f.answer(strings.TrimSpace(code)); err != nil {
		return SignInSessionView{}, err
	}
	// Give the goroutine a brief moment to advance state
	time.Sleep(15 * time.Millisecond)
	return f.snapshot(), nil
}

type signInFlowKey struct{}

func (f *signInFlow) withContext(ctx context.Context) context.Context {
	return context.WithValue(ctx, signInFlowKey{}, f)
}

func signInFlowFrom(ctx context.Context) *signInFlow {
	f, _ := ctx.Value(signInFlowKey{}).(*signInFlow)
	return f
}

func (f *signInFlow) setAuthContext(email, sessionToken string) {
	f.mu.Lock()
	if email != "" {
		f.view.Email = email
	}
	f.sessionToken = sessionToken
	f.mu.Unlock()
}

func (r *signInRegistry) Resend(ctx context.Context, sessionID string) (SignInSessionView, error) {
	r.mu.Lock()
	f, ok := r.flows[sessionID]
	r.mu.Unlock()
	if !ok {
		return SignInSessionView{}, errors.New("sign-in session not found")
	}

	f.mu.Lock()
	state := f.view.State
	email := f.view.Email
	sessionToken := f.sessionToken
	f.mu.Unlock()

	resendCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	switch state {
	case StepEmailCode:
		if sessionToken != "" {
			if err := fxa.ResendSessionCode(resendCtx, sessionToken); err != nil {
				return SignInSessionView{}, err
			}
		}
		f.mu.Lock()
		f.view.PromptMessage = fmt.Sprintf("Sent a fresh 6-digit verification code to %s.", email)
		f.view.ErrorMessage = ""
		f.view.UpdatedAt = time.Now().UTC()
		f.mu.Unlock()
		return f.snapshot(), nil
	case StepUnblockCode:
		if err := fxa.SendUnblockCode(resendCtx, email); err != nil {
			return SignInSessionView{}, err
		}
		f.mu.Lock()
		f.view.PromptMessage = fmt.Sprintf("Sent a fresh unblock code to %s.", email)
		f.view.ErrorMessage = ""
		f.view.UpdatedAt = time.Now().UTC()
		f.mu.Unlock()
		return f.snapshot(), nil
	default:
		return SignInSessionView{}, fmt.Errorf("cannot resend code while sign-in is in state %q", state)
	}
}

func (r *signInRegistry) Cancel(sessionID string) bool {
	r.mu.Lock()
	f, ok := r.flows[sessionID]
	if ok {
		delete(r.flows, sessionID)
	}
	r.mu.Unlock()
	if ok {
		f.cancel()
	}
	return ok
}

func (r *signInRegistry) pruneLocked() {
	for id, f := range r.flows {
		snap := f.snapshot()
		if (snap.State == StepCompleted || snap.State == StepFailed) && time.Since(snap.UpdatedAt) > signInRetention {
			delete(r.flows, id)
		}
	}
}

func (f *signInFlow) snapshot() SignInSessionView {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.view
}

func (f *signInFlow) setState(state, prompt, captcha, errText string) {
	f.mu.Lock()
	f.view.State = state
	f.view.PromptMessage = prompt
	f.view.CaptchaImageURL = captcha
	f.view.ErrorMessage = errText
	f.view.UpdatedAt = time.Now().UTC()
	f.mu.Unlock()
}

func (f *signInFlow) ask(ctx context.Context, state, prompt, captcha, errText string) (string, error) {
	f.setState(state, prompt, captcha, errText)
	select {
	case val := <-f.input:
		f.setState(StepWorking, "Verifying code with Mozilla...", "", "")
		return val, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (f *signInFlow) answer(val string) error {
	snap := f.snapshot()
	switch snap.State {
	case StepEmailCode, StepTOTP, StepUnblockCode, StepCaptcha:
	default:
		return fmt.Errorf("sign-in session is in state %q and not awaiting verification input", snap.State)
	}
	select {
	case f.input <- val:
		return nil
	case <-time.After(5 * time.Second):
		return errors.New("timed out delivering verification code")
	}
}

func (f *signInFlow) finish(acctID string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.view.UpdatedAt = time.Now().UTC()
	if err != nil {
		f.view.State = StepFailed
		f.view.ErrorMessage = fxa.Message(err)
		f.view.PromptMessage = "Firefox Account sign-in failed"
		return
	}
	f.view.State = StepCompleted
	f.view.AccountID = acctID
	f.view.PromptMessage = "Firefox Account added and ready"
	f.view.ErrorMessage = ""
}

func (r *signInRegistry) defaultRun(
	ctx context.Context,
	email, password string,
	ask func(state, prompt, captcha, errText string) (string, error),
) (string, error) {
	ctx = fxa.WithCaptchaSolver(ctx, func(_ context.Context, image string) (string, error) {
		return ask(StepCaptcha, "Mozilla Fastly requested CAPTCHA verification.", image, "")
	})

	resp, err := fxa.Login(ctx, email, password)
	email = fxa.SignedInEmail(email, resp, err)
	if flow := signInFlowFrom(ctx); flow != nil {
		flow.setAuthContext(email, "")
	}
	lastErrText := ""
	for attempt := 0; fxa.Errno(err) == fxa.ErrnoRequestBlocked && attempt < maxCodeAttempts; attempt++ {
		if attempt == 0 {
			if sendErr := fxa.SendUnblockCode(ctx, email); sendErr != nil {
				return "", sendErr
			}
		} else {
			lastErrText = "Unblock code rejected by Mozilla; check latest email."
		}
		code, askErr := ask(StepUnblockCode, fmt.Sprintf("Enter the unblock code emailed to %s.", email), "", lastErrText)
		if askErr != nil {
			return "", askErr
		}
		resp, err = fxa.LoginWithUnblockCode(ctx, email, password, code)
		email = fxa.SignedInEmail(email, resp, err)
		if flow := signInFlowFrom(ctx); flow != nil {
			flow.setAuthContext(email, "")
		}
	}
	if err != nil {
		return "", err
	}

	if flow := signInFlowFrom(ctx); flow != nil {
		flow.setAuthContext(email, resp.SessionToken)
	}

	var token *fxa.TokenResponse
	if !resp.Verified {
		emailVerified := resp.EmailVerified == nil || *resp.EmailVerified
		if resp.VerificationMethod != "totp-2fa" && emailVerified && resp.VerificationReason != "change_password" {
			// Mozilla FxA sets verified=false (tokenVerified=false) on heuristic
			// unrecognized-device logins while keeping mustVerify=false unless the
			// session is flagged suspect/global/syncEmail. Try exchanging the OAuth
			// token first: if mustVerify==false, FxA grants the VPN token directly
			// without needing any OTP!
			if directTok, tokErr := fxa.OAuthTokenDirect(ctx, resp.SessionToken); tokErr == nil && directTok != nil {
				token = directTok
			} else if errno := fxa.Errno(tokErr); errno != fxa.ErrnoUnverifiedSession && errno != fxa.ErrnoUnverifiedAccount && errno != 0 {
				return "", tokErr
			}
		}

		if token == nil {
			// Ensure Mozilla actually delivers a 6-digit OTP email when verification
			// is required (e.g. newly registered unverified accounts where /account/login
			// defaulted to verificationMethod="email" link, or sessions where login
			// verification email was deferred).
			if resp.VerificationMethod != "totp-2fa" && resp.VerificationMethod != "email-2fa" {
				if resendErr := fxa.ResendSessionCode(ctx, resp.SessionToken); resendErr != nil {
					logx.Warn("requesting 6-digit code via /session/resend_code failed email=%s err=%s", logx.Email(email), logx.Err(resendErr))
				}
			}

			step, prompt, verifyFn := StepEmailCode, fmt.Sprintf("Enter the 6-digit verification code emailed to %s.", email), fxa.VerifySession
			if resp.VerificationMethod == "totp-2fa" {
				step, prompt, verifyFn = StepTOTP, "Enter the 6-digit TOTP code from your authenticator app.", fxa.VerifyTOTP
			}
			errMsg := ""
			verified := false
			for tries := 0; tries < maxCodeAttempts; tries++ {
				code, askErr := ask(step, prompt, "", errMsg)
				if askErr != nil {
					return "", askErr
				}
				verifyErr := verifyFn(ctx, resp.SessionToken, code)
				if verifyErr == nil {
					verified = true
					break
				}
				if fxa.HTTPStatus(verifyErr) == http.StatusTooManyRequests {
					return "", verifyErr
				}
				errMsg = fxa.Message(verifyErr)
			}
			if !verified {
				return "", errors.New("maximum verification code attempts exceeded")
			}
		}
	}

	if token == nil {
		token, err = fxa.OAuthTokenDirect(ctx, resp.SessionToken)
		if err != nil {
			return "", err
		}
	}
	_ = fxa.DestroySession(ctx, resp.SessionToken)

	now := time.Now()
	acc, _, err := r.server.store.Add(email, &fxa.SavedTokens{
		AccessToken:  token.AccessToken,
		RefreshToken: token.RefreshToken,
		Scope:        token.Scope,
		ExpiresIn:    token.ExpiresIn,
		ObtainedAt:   now,
	}, now)
	if err != nil {
		return "", err
	}
	_ = r.server.store.SetPassword(acc.ID, password)
	r.server.appendOrderID(acc.ID)

	if u, qErr := guardian.RefreshProxyUsage(ctx, r.server.guardianEndpoint, token.AccessToken); qErr == nil && u != nil {
		usage := proxy.AccountUsage(u)
		_ = r.server.store.SaveUsage(acc.ID, usage)
	}
	logx.Info("signed in Firefox account email=%s id=%s", logx.Email(email), acc.ID)
	return acc.ID, nil
}
