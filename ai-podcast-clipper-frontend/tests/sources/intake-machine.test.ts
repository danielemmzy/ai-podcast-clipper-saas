import test from "node:test";
import assert from "node:assert/strict";

import {
  canStart,
  initialIntakeState,
  intakeReducer,
  isReady,
  retryMode,
} from "../../src/lib/sources/intake-machine.ts";
import type {
  IntakeAction,
  IntakeState,
} from "../../src/lib/sources/intake-machine.ts";

const VALID_FILE = {
  name: "episode.mp4",
  size: 1_000,
  contentType: "video/mp4",
};

function selectFile(state: IntakeState = initialIntakeState): IntakeState {
  return intakeReducer(state, { type: "SELECT_FILE", file: VALID_FILE });
}

function withRights(state: IntakeState = initialIntakeState): IntakeState {
  return intakeReducer(state, { type: "SET_RIGHTS", confirmed: true });
}

/** selected + rights confirmed, ready to start. */
function readyToStart(): IntakeState {
  return withRights(selectFile());
}

function uploading(): IntakeState {
  return intakeReducer(readyToStart(), { type: "START" });
}

function confirming(): IntakeState {
  return intakeReducer(uploading(), {
    type: "UPLOADED",
    sourceId: "source-1",
  });
}

function ready(): IntakeState {
  return intakeReducer(confirming(), {
    type: "CONFIRMED",
    sourceId: "source-1",
  });
}

/* ------------------------------------------------------------ happy path */

test("a valid selection fills the file and clears errors", () => {
  const state = selectFile();

  assert.equal(state.status, "idle");
  assert.deepEqual(state.file, {
    name: "episode.mp4",
    size: 1_000,
    contentType: "video/mp4",
    extension: "mp4",
  });
  assert.equal(state.error, null);
  assert.equal(state.progress, 0);
});

test("start requires a file and confirmed rights", () => {
  assert.equal(canStart(initialIntakeState), false);
  assert.equal(canStart(selectFile()), false);
  assert.equal(canStart(readyToStart()), true);

  const noRights = intakeReducer(selectFile(), { type: "START" });
  assert.equal(noRights.status, "error");
  assert.equal(noRights.error?.code, "RIGHTS_REQUIRED");

  const noFile = intakeReducer(withRights(), { type: "START" });
  assert.equal(noFile.status, "error");
  assert.equal(noFile.error?.code, "NO_FILE");
});

test("uploading reports monotonic, clamped progress", () => {
  let state = uploading();
  assert.equal(state.status, "uploading");
  assert.equal(state.progress, 0);

  state = intakeReducer(state, { type: "PROGRESS", loaded: 40, total: 100 });
  assert.equal(state.progress, 0.4);

  // A late smaller event must not move the bar backwards.
  state = intakeReducer(state, { type: "PROGRESS", loaded: 10, total: 100 });
  assert.equal(state.progress, 0.4);

  state = intakeReducer(state, { type: "PROGRESS", loaded: 200, total: 100 });
  assert.equal(state.progress, 1);

  state = intakeReducer(state, { type: "PROGRESS", loaded: -5, total: 100 });
  assert.equal(state.progress, 1);
});

test("a finished PUT enters confirming, never ready", () => {
  const state = intakeReducer(uploading(), {
    type: "UPLOADED",
    sourceId: "source-1",
  });

  assert.equal(state.status, "confirming");
  assert.equal(state.progress, 1);
  assert.equal(state.sourceId, "source-1");
  assert.equal(isReady(state), false);
});

test("only CONFIRMED from confirming reaches ready", () => {
  const state = intakeReducer(confirming(), {
    type: "CONFIRMED",
    sourceId: "source-1",
  });

  assert.equal(state.status, "ready");
  assert.equal(state.sourceId, "source-1");
  assert.equal(state.error, null);
  assert.equal(isReady(state), true);
});

/* ------------------------------------------------------- illegal transitions */

test("CONFIRMED is ignored outside confirming", () => {
  const states = [
    initialIntakeState,
    selectFile(),
    uploading(),
    intakeReducer(uploading(), {
      type: "FAIL",
      code: "UPLOAD_FAILED",
      message: "boom",
      phase: "upload",
    }),
  ];

  for (const state of states) {
    const result = intakeReducer(state, {
      type: "CONFIRMED",
      sourceId: "source-1",
    });
    assert.notEqual(result.status, "ready", state.status);
  }
});

test("CONFIRMED without an id is ignored", () => {
  const state = intakeReducer(confirming(), {
    type: "CONFIRMED",
    sourceId: "   ",
  });
  assert.equal(state.status, "confirming");
});

test("a stray UPLOADED or PROGRESS before START is ignored", () => {
  assert.equal(
    intakeReducer(selectFile(), { type: "UPLOADED", sourceId: "s" }).status,
    "idle",
  );
  assert.equal(
    intakeReducer(selectFile(), { type: "PROGRESS", loaded: 1, total: 1 })
      .status,
    "idle",
  );
});

test("actions cannot disturb an upload in flight", () => {
  const state = uploading();

  assert.equal(
    intakeReducer(state, { type: "SELECT_FILE", file: VALID_FILE }),
    state,
  );
  assert.equal(
    intakeReducer(state, { type: "SET_RIGHTS", confirmed: false }),
    state,
  );
  assert.equal(intakeReducer(state, { type: "START" }), state);
});

test("a ready source cannot be edited or failed back into a bad state", () => {
  const state = ready();

  assert.equal(
    intakeReducer(state, { type: "SELECT_FILE", file: VALID_FILE }),
    state,
  );
  assert.equal(
    intakeReducer(state, {
      type: "FAIL",
      code: "LATE",
      message: "late failure",
      phase: "confirm",
    }),
    state,
  );
  assert.equal(intakeReducer(state, { type: "START" }), state);
});

test("ready is unreachable from every state except CONFIRMED on confirming", () => {
  const states: IntakeState[] = [
    initialIntakeState,
    selectFile(),
    readyToStart(),
    uploading(),
    confirming(),
    intakeReducer(uploading(), {
      type: "FAIL",
      code: "UPLOAD_FAILED",
      message: "boom",
      phase: "upload",
    }),
  ];

  const actions: IntakeAction[] = [
    { type: "SELECT_FILE", file: VALID_FILE },
    { type: "SET_RIGHTS", confirmed: true },
    { type: "START" },
    { type: "PROGRESS", loaded: 1, total: 1 },
    { type: "UPLOADED", sourceId: "source-1" },
    { type: "RETRY_CONFIRM" },
    { type: "CONFIRMED", sourceId: "source-1" },
    { type: "FAIL", code: "X", message: "x", phase: "confirm" },
    { type: "RESET" },
  ];

  for (const state of states) {
    for (const action of actions) {
      const allowed =
        state.status === "confirming" && action.type === "CONFIRMED";
      const result = intakeReducer(state, action);
      if (!allowed) {
        assert.notEqual(
          result.status,
          "ready",
          `${state.status} + ${action.type} must not reach ready`,
        );
      }
    }
  }
});

/* ---------------------------------------------------------------- retries */

test("a failed upload retries by uploading again", () => {
  const state = intakeReducer(uploading(), {
    type: "FAIL",
    code: "UPLOAD_FAILED",
    message: "network",
    phase: "upload",
  });

  assert.equal(state.status, "error");
  assert.equal(retryMode(state), "upload");
  assert.equal(canStart(state), true);

  const retried = intakeReducer(state, { type: "START" });
  assert.equal(retried.status, "uploading");
  assert.equal(retried.progress, 0);
});

test("a failed verification retries the check, not the transfer", () => {
  const state = intakeReducer(confirming(), {
    type: "FAIL",
    code: "NOT_UPLOADED",
    message: "storage has no object",
    phase: "confirm",
  });

  assert.equal(state.status, "error");
  assert.equal(state.sourceId, "source-1");
  assert.equal(retryMode(state), "confirm");

  const retried = intakeReducer(state, { type: "RETRY_CONFIRM" });
  assert.equal(retried.status, "confirming");
  assert.equal(retried.sourceId, "source-1");
  assert.equal(retried.error, null);
});

test("RETRY_CONFIRM without a source id is ignored", () => {
  const state = intakeReducer(initialIntakeState, {
    type: "FAIL",
    code: "X",
    message: "x",
    phase: "confirm",
  });
  assert.equal(retryMode(state), null);
  assert.equal(intakeReducer(state, { type: "RETRY_CONFIRM" }), state);
});

/* -------------------------------------------------------------- selection */

test("an invalid selection reports the reason and keeps no file", () => {
  const state = intakeReducer(initialIntakeState, {
    type: "SELECT_FILE",
    file: { name: "episode.mp4", size: 0, contentType: "video/mp4" },
  });

  assert.equal(state.status, "idle");
  assert.equal(state.file, null);
  assert.equal(state.error?.code, "EMPTY_FILE");
  assert.equal(state.error?.phase, null);
});

test("an invalid selection keeps an already-confirmed rights box", () => {
  const state = intakeReducer(withRights(), {
    type: "SELECT_FILE",
    file: { name: "episode.mp4", size: 0, contentType: "video/mp4" },
  });
  assert.equal(state.rightsConfirmed, true);
});

test("RESET returns to a blank intake", () => {
  assert.deepEqual(
    intakeReducer(ready(), { type: "RESET" }),
    initialIntakeState,
  );
});
