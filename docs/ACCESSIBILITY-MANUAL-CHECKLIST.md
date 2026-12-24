# Manual screen-reader accessibility checklist

Automated Chrome accessibility-tree and keyboard checks passed on 2026-12-24.
They do **not** replace a human screen-reader session. Complete this checklist
with a real screen reader (NVDA on Windows, JAWS, or VoiceOver on macOS) and
record the result. Do not mark the item done until a person performs it.

## Code changes prepared in this session

- Dashboard layout: a "Skip to main content" link is the first focus stop and
  moves focus to `<main id="main-content">`.
- Login and signup: field errors are linked with `aria-describedby`, announced
  with `role="alert"`, and marked with `aria-invalid`.
- Upload intake: upload/verify area is a labelled `role="status"` live region;
  the progress bar exposes `role="progressbar"`, value and label; errors use
  `role="alert"`.
- URL intake: invalid-URL feedback is linked with `aria-describedby` and uses
  `role="alert"`.
- Source review: preview, playback and retention errors use `role="alert"`;
  existing approve/reject status messages use `role="status"`.

## Session steps (about 20 minutes)

Use a local operator account and a small synthetic upload. Do not use
production data.

### 1. Login and signup pages (`/login`, `/signup`)

1. Turn on the screen reader. Navigate with Tab only from the address bar.
2. Confirm every control is announced with a name, role and state. The email and
   password fields must say "edit" and "required".
3. Submit an empty form. Confirm each field error is read and that focus/error
   state is clear.
4. Submit wrong credentials. Confirm the error banner is announced.
5. Confirm no focus is trapped and the submit button has a visible focus ring.

### 2. Dashboard and mobile navigation (390 px viewport if possible)

1. Confirm the first Tab stop is "Skip to main content"; press Enter and
   confirm focus moves past the header.
2. Tab through the header: logo, primary navigation (desktop), account menu
   button ("Account menu for ..."), then page content.
3. On a narrow viewport, open the account menu with Enter/Space. Confirm Studio,
   Usage, Billing and Sign out are reachable with arrow keys and announced.
4. Press Escape to close the menu; confirm focus returns to the menu button.
5. Confirm the active page has `aria-current="page"`.

### 3. Upload flow (`/dashboard`)

1. Tab to the file drop area. Confirm it is announced as a button and Enter or
   Space opens the file picker.
2. Select a small synthetic supported file and tick the rights checkbox.
   Confirm the checkbox has a visible focus ring and is announced as checked.
3. Start the upload. Confirm progress is announced (for example "Upload
   progress, 40 percent") and the upload/verifying status is not silent.
4. Trigger a validation error (unsupported file or no rights). Confirm the
   error message is announced and focus is not lost.

### 4. Candidate review (`/dashboard/sources/<id>`)

1. Navigate to a seeded source with candidates.
2. Tab through each candidate card. Confirm the candidate title is a level-2
   heading and the card controls follow in reading order.
3. Use "Play clip" / "Preview" and confirm loading and error messages are
   announced.
4. Edit a title: confirm validation errors are announced; Cancel returns focus
   to a sensible control.
5. Approve a candidate and reject another with a reason. Confirm the status
   message is announced and the approved/rejected state is read.

### 5. Usage and billing-disabled state

1. Open `/dashboard/usage`. Confirm the page has one level-1 heading and the
   budget/ledger tables have readable headers.
2. Open `/dashboard/billing`. Confirm the disabled notice is read, there is no
   "Buy credits" button and no purchase control is focusable.
3. Confirm keyboard focus is always visible on every page (`Tab` through the
   main controls; no invisible focus).

## Record the result

Copy this block into your reply (do not include secrets):

```text
Screen reader: <NVDA/JAWS/VoiceOver and version>
Browser/OS: <browser and OS>
Date:
Login/signup: pass/fail — notes
Dashboard/skip link/mobile nav: pass/fail — notes
Upload progress/errors: pass/fail — notes
Candidate review: pass/fail — notes
Usage/billing disabled: pass/fail — notes
Any blocker:
```

Known remaining manual checks: this session, and visual review of the newly
added skip link, error live regions and progressbar attributes in Chrome.
