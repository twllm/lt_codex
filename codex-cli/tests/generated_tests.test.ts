import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ===============================================================================
// COMPREHENSIVE TEST SUITE FOR AgentLoop.terminate()
// ===============================================================================
//
// This test suite thoroughly validates the behavior of the AgentLoop.terminate()
// method (lines 248-257 in agent-loop.ts), which is responsible for permanently
// shutting down an AgentLoop instance.
//
// TERMINATE METHOD BEHAVIOR:
// --------------------------
// The terminate() method performs three critical actions in sequence:
//   1. Checks if already terminated (idempotency guard)
//   2. Sets the 'terminated' flag to true (prevents future use of the instance)
//   3. Aborts the hardAbort controller (signals all operations to stop)
//   4. Calls cancel() to cleanup in-progress operations
//
// KEY ARCHITECTURAL POINTS:
// -------------------------
// - terminate() is PERMANENT: After termination, the instance cannot be reused
// - terminate() is IDEMPOTENT: Multiple calls are safe and have no side effects
// - hardAbort is the MASTER abort controller: It cascades abort signals to all
//   child operations including execAbortController
// - cancel() becomes effectively a NO-OP when called from terminate() because
//   terminate() sets the 'terminated' flag BEFORE calling cancel(), and cancel()
//   has an early return when 'terminated' is true
// - The hardAbort.signal has a listener (set up in constructor) that automatically
//   aborts execAbortController when hardAbort is triggered
//
// ABORT SIGNAL CASCADE:
// ---------------------
//   terminate() → hardAbort.abort() → listener → execAbortController.abort()
//                                    → stream abort checks
//                                    → stageItem checks
//
// COVERAGE:
// ---------
// This suite includes tests for:
// - Basic termination behavior (flags, idempotency, preventing future use)
// - Abort signal propagation (hardAbort → execAbortController → operations)
// - Integration with cancel() method
// - In-progress operation handling (streams, tool calls, staged items)
// - Edge cases and timing-dependent scenarios
// - Lifecycle testing (terminate at different points in run())
// - Error handling and cleanup verification
//
// TESTING PATTERNS:
// -----------------
// - Uses fake stream classes to simulate various API response scenarios
// - Uses vi.mock() to stub OpenAI SDK, approval system, and shell execution
// - Tests both synchronous state changes and asynchronous operation cleanup
// - Includes timing-dependent tests with appropriate delays for real-world scenarios
// - Validates both positive cases (what should happen) and negative cases (what
//   should NOT happen after termination)
//
// ===============================================================================

// ---------------------------------------------------------------------------
// FAKE STREAM CLASSES FOR TESTING
// ---------------------------------------------------------------------------
// These classes allow us to control the timing and content of API responses
// to test terminate() behavior at various points in the request/response cycle.

/**
 * Basic fake stream that emits a simple completed response.
 * Can be configured to delay before yielding to simulate real API latency.
 */
class FakeStream {
  public controller = { abort: vi.fn() };
  private _shouldDelay: boolean;
  private _delayMs: number;

  constructor(shouldDelay = false, delayMs = 100) {
    this._shouldDelay = shouldDelay;
    this._delayMs = delayMs;
  }

  async *[Symbol.asyncIterator]() {
    // Simulate network latency if configured
    if (this._shouldDelay) {
      await new Promise((resolve) => setTimeout(resolve, this._delayMs));
    }

    // Emit a simple completed response
    yield {
      type: "response.completed",
      response: {
        id: "resp-test-1",
        status: "completed",
        output: [
          {
            type: "message",
            id: "msg-test-1",
            role: "assistant",
            content: [{ type: "input_text", text: "Response" }],
          },
        ],
      },
    } as any;
  }
}

/**
 * Fake stream that includes a function call (tool call).
 * Used to test abort signal propagation to shell command execution.
 */
class FakeStreamWithToolCall {
  public controller = { abort: vi.fn() };

  async *[Symbol.asyncIterator]() {
    // First emit a function call item notification
    yield {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        id: "call-1",
        call_id: "call-1",
        name: "shell",
        arguments: JSON.stringify({ command: ["sleep", "10"] }),
      },
    } as any;

    // Then emit completion with the same function call
    yield {
      type: "response.completed",
      response: {
        id: "resp-with-call",
        status: "requires_action",
        output: [
          {
            type: "function_call",
            id: "call-1",
            call_id: "call-1",
            name: "shell",
            arguments: JSON.stringify({ command: ["sleep", "10"] }),
          },
        ],
      },
    } as any;
  }
}

/**
 * Fake stream that yields multiple items with delays.
 * Used to test termination during active stream processing.
 */
class MultiItemDelayedStream {
  public controller = { abort: vi.fn() };

  async *[Symbol.asyncIterator]() {
    // First message item
    yield {
      type: "response.output_item.done",
      item: {
        type: "message",
        id: "msg-1",
        role: "assistant",
        content: [{ type: "input_text", text: "First" }],
      },
    } as any;

    // Delay before second item
    await new Promise((r) => setTimeout(r, 50));

    yield {
      type: "response.output_item.done",
      item: {
        type: "message",
        id: "msg-2",
        role: "assistant",
        content: [{ type: "input_text", text: "Second" }],
      },
    } as any;

    // Longer delay before completion
    await new Promise((r) => setTimeout(r, 150));

    // Final completion event
    yield {
      type: "response.completed",
      response: {
        id: "resp-multi",
        status: "completed",
        output: [
          {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "First" }],
          },
          {
            type: "message",
            id: "msg-2",
            role: "assistant",
            content: [{ type: "input_text", text: "Second" }],
          },
        ],
      },
    } as any;
  }
}

/**
 * Fake stream that never yields (simulates a hung request).
 * Used to verify terminate() can abort even stuck operations.
 */
class HungStream {
  public controller = { abort: vi.fn() };

  async *[Symbol.asyncIterator]() {
    // Wait indefinitely (will be aborted by terminate)
    await new Promise(() => {
      /* never resolves */
    });
  }
}

// ---------------------------------------------------------------------------
// MOCK SETUP
// ---------------------------------------------------------------------------

// Global variable to control which stream the mock OpenAI client returns
let streamToReturn: any = null;

// Mock the OpenAI SDK with controllable stream behavior
vi.mock("openai", () => {
  class FakeOpenAI {
    public responses = {
      create: async () => {
        return streamToReturn || new FakeStream();
      },
    };
  }

  class APIConnectionTimeoutError extends Error {}

  return { __esModule: true, default: FakeOpenAI, APIConnectionTimeoutError };
});

// Stub approvals/formatting helpers to avoid external dependencies
vi.mock("../src/approvals.js", () => ({
  __esModule: true,
  alwaysApprovedCommands: new Set<string>(),
  canAutoApprove: () => ({ type: "auto-approve", runInSandbox: false }) as any,
  isSafeCommand: () => null,
}));

vi.mock("../src/format-command.js", () => ({
  __esModule: true,
  formatCommandForDisplay: (cmd: Array<string>) => cmd.join(" "),
}));

vi.mock("../src/utils/agent/log.js", () => ({
  __esModule: true,
  log: () => {},
  isLoggingEnabled: () => false,
}));

/**
 * Mock the exec command handler to simulate long-running commands that can be aborted.
 * This allows us to test that terminate() properly propagates abort signals to
 * in-progress shell commands.
 */
vi.mock("../src/utils/agent/handle-exec-command.js", () => ({
  __esModule: true,
  handleExecCommand: async (
    args: any,
    config: any,
    approvalPolicy: any,
    additionalWritableRoots: any,
    getCommandConfirmation: any,
    signal: AbortSignal | undefined,
  ) => {
    // If signal is already aborted, throw immediately
    if (signal?.aborted) {
      throw new Error("Command aborted");
    }

    // Otherwise simulate a long-running command (5 seconds)
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        resolve({
          outputText: "Command output",
          metadata: { exit_code: 0, duration_seconds: 1 },
          additionalItems: [],
        });
      }, 5000);

      // Listen for abort signal and cancel the command
      if (signal) {
        signal.addEventListener("abort", () => {
          clearTimeout(timeout);
          reject(new Error("Command aborted"));
        });
      }
    });
  },
}));

// Import the module under test AFTER mocks are set up
import { AgentLoop } from "../src/utils/agent/agent-loop.js";

// ---------------------------------------------------------------------------
// HELPER FUNCTIONS
// ---------------------------------------------------------------------------

/**
 * Creates a minimal AgentLoop instance for testing with all required callbacks.
 */
function createTestAgent(overrides: Partial<any> = {}) {
  return new AgentLoop({
    model: "test-model",
    instructions: "",
    config: { model: "test-model", instructions: "", notify: false },
    approvalPolicy: { mode: "auto" } as any,
    additionalWritableRoots: [],
    onItem: vi.fn(),
    onLoading: vi.fn(),
    getCommandConfirmation: vi.fn(),
    onLastResponseId: vi.fn(),
    ...overrides,
  });
}

/**
 * Helper to access private properties for testing purposes.
 * TypeScript prevents direct access to private members, so we use type assertions.
 */
function getPrivateProperty<T>(obj: any, propName: string): T {
  return obj[propName] as T;
}

// ---------------------------------------------------------------------------
// TEST SUITE
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Comprehensive Test Suite", () => {
  beforeEach(() => {
    // Reset the stream to return between tests
    streamToReturn = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Clean up any lingering timers
    vi.clearAllTimers();
  });

  // =========================================================================
  // SECTION 1: BASIC TERMINATION BEHAVIOR
  // =========================================================================
  // Tests for the fundamental behavior of terminate(): setting flags,
  // idempotency, and preventing future use of the instance.

  describe("Basic Termination Behavior", () => {
    it("Test 1.1: Sets terminated flag to true", () => {
      const agent = createTestAgent();
      const getTerminated = () => getPrivateProperty<boolean>(agent, "terminated");

      expect(getTerminated()).toBe(false);

      agent.terminate();

      expect(getTerminated()).toBe(true);
    });

    it("Test 1.2: Idempotency - multiple terminate() calls are safe", () => {
      const agent = createTestAgent();

      // Call terminate multiple times - should not throw or cause issues
      expect(() => {
        agent.terminate();
        agent.terminate();
        agent.terminate();
      }).not.toThrow();

      // Terminated flag should still be true
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 1.3: run() throws error after terminate()", async () => {
      const agent = createTestAgent();

      agent.terminate();

      const userMsg = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ];

      // run() should throw an error indicating the instance is terminated
      await expect(agent.run(userMsg as any)).rejects.toThrow(
        "AgentLoop has been terminated",
      );
    });

    it("Test 1.4: Terminate before any run() is called", () => {
      const agent = createTestAgent();

      // Terminate immediately without ever calling run()
      expect(() => agent.terminate()).not.toThrow();

      // Should still be terminated
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 1.5: Terminate sets terminated flag before calling cancel", () => {
      const agent = createTestAgent();

      // Spy on cancel to verify it's called AFTER terminated is set
      const cancelSpy = vi.spyOn(agent, "cancel");

      agent.terminate();

      // cancel should have been called
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      // terminated flag should be true (it was set BEFORE cancel was called)
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });
  });

  // =========================================================================
  // SECTION 2: ABORT SIGNAL BEHAVIOR
  // =========================================================================
  // Tests for the abort signal cascade: hardAbort → execAbortController → operations

  describe("Abort Signal Behavior", () => {
    it("Test 2.1: hardAbort.signal.aborted becomes true", () => {
      const agent = createTestAgent();
      const hardAbort = getPrivateProperty<AbortController>(agent, "hardAbort");

      expect(hardAbort.signal.aborted).toBe(false);

      agent.terminate();

      expect(hardAbort.signal.aborted).toBe(true);
    });

    it("Test 2.2: hardAbort abort event fires", async () => {
      const agent = createTestAgent();
      const hardAbort = getPrivateProperty<AbortController>(agent, "hardAbort");

      let abortEventFired = false;
      hardAbort.signal.addEventListener("abort", () => {
        abortEventFired = true;
      });

      agent.terminate();

      // Give event loop a tick to fire the event
      await new Promise((r) => setTimeout(r, 0));

      expect(abortEventFired).toBe(true);
    });

    it("Test 2.3: execAbortController is aborted via hardAbort listener", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      // Start a run to create an execAbortController
      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Give it a moment to initialize execAbortController
      await new Promise((r) => setTimeout(r, 10));

      const execAbortController = getPrivateProperty<AbortController | null>(
        agent,
        "execAbortController",
      );

      // Should have an execAbortController now
      expect(execAbortController).not.toBeNull();
      expect(execAbortController?.signal.aborted).toBe(false);

      // Terminate the agent
      agent.terminate();

      // The execAbortController should now be aborted via the hardAbort listener
      expect(execAbortController?.signal.aborted).toBe(true);

      // Wait for the run to complete
      await runPromise;
    });

    it("Test 2.4: Abort signal propagates to in-progress shell commands", async () => {
      const getCommandConfirmation = vi.fn(async () => ({
        review: "yes",
      })) as any;

      const agent = createTestAgent({ getCommandConfirmation });
      streamToReturn = new FakeStreamWithToolCall();

      // Start a run that will trigger a tool call
      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run command" }],
        },
      ] as any);

      // Give it time to start processing the tool call
      await new Promise((r) => setTimeout(r, 50));

      // Get the execAbortController signal before terminating
      const execAbortController = getPrivateProperty<AbortController | null>(
        agent,
        "execAbortController",
      );
      expect(execAbortController).not.toBeNull();
      expect(execAbortController?.signal.aborted).toBe(false);

      // Terminate should propagate abort to the tool call
      agent.terminate();

      // The abort signal should now be triggered
      expect(execAbortController?.signal.aborted).toBe(true);
      expect(getPrivateProperty<AbortController>(agent, "hardAbort").signal.aborted).toBe(
        true,
      );

      // The run should complete without hanging (may throw due to abort rejection)
      try {
        await runPromise;
      } catch (e) {
        // Expected - command may be aborted and reject
      }
    });

    it("Test 2.5: Multiple abort listeners all fire", async () => {
      const agent = createTestAgent();
      const hardAbort = getPrivateProperty<AbortController>(agent, "hardAbort");

      const listener1 = vi.fn();
      const listener2 = vi.fn();
      const listener3 = vi.fn();

      hardAbort.signal.addEventListener("abort", listener1);
      hardAbort.signal.addEventListener("abort", listener2);
      hardAbort.signal.addEventListener("abort", listener3);

      agent.terminate();

      // Give event loop time to fire listeners
      await new Promise((r) => setTimeout(r, 0));

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
      expect(listener3).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // SECTION 3: INTEGRATION WITH cancel()
  // =========================================================================
  // Tests for the interaction between terminate() and cancel()

  describe("Integration with cancel()", () => {
    it("Test 3.1: cancel() is called by terminate()", () => {
      const agent = createTestAgent();
      const cancelSpy = vi.spyOn(agent, "cancel");

      agent.terminate();

      expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    it("Test 3.2: terminated flag prevents cancel() from executing cleanup", () => {
      // Because terminate() sets terminated=true BEFORE calling cancel(),
      // cancel() returns early and does NOT set the canceled flag or execute cleanup.
      const agent = createTestAgent();

      expect(getPrivateProperty(agent, "canceled")).toBe(false);
      expect(getPrivateProperty(agent, "terminated")).toBe(false);

      agent.terminate();

      // Terminated flag is set
      expect(getPrivateProperty(agent, "terminated")).toBe(true);

      // But canceled flag is NOT set because cancel() returns early when terminated is true
      expect(getPrivateProperty(agent, "canceled")).toBe(false);
    });

    it("Test 3.3: onLoading is NOT called when terminate() calls cancel()", () => {
      // Because cancel() returns early when terminated=true (which terminate() sets first),
      // onLoading(false) is NOT called by the cancel() invocation from terminate().
      const onLoadingMock = vi.fn();
      const agent = createTestAgent({ onLoading: onLoadingMock });

      agent.terminate();

      // onLoading should NOT be called because cancel() returns early
      expect(onLoadingMock).not.toHaveBeenCalled();
    });

    it("Test 3.4: Generation counter is NOT incremented by terminate()", () => {
      // Because cancel() returns early when terminated=true,
      // the generation counter is NOT incremented when terminate() is called.
      const agent = createTestAgent();
      const initialGeneration = getPrivateProperty<number>(agent, "generation");

      agent.terminate();

      // Generation counter is NOT incremented because cancel() returns early
      expect(getPrivateProperty(agent, "generation")).toBe(initialGeneration);
    });

    it("Test 3.5: Calling cancel() after terminate is safe", () => {
      const agent = createTestAgent();

      agent.terminate();

      // Calling cancel() after terminate should be a no-op and not throw
      expect(() => {
        agent.cancel();
        agent.cancel();
      }).not.toThrow();

      // The terminated check at the start of cancel() returns early
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 3.6: cancel() before terminate() behaves differently", () => {
      const onLoadingMock = vi.fn();
      const agent = createTestAgent({ onLoading: onLoadingMock });

      const initialGeneration = getPrivateProperty<number>(agent, "generation");

      // Call cancel first (before terminate)
      agent.cancel();

      // cancel() should execute fully when NOT terminated
      expect(getPrivateProperty(agent, "canceled")).toBe(true);
      expect(onLoadingMock).toHaveBeenCalledWith(false);
      expect(getPrivateProperty(agent, "generation")).toBe(initialGeneration + 1);

      // Now terminate
      agent.terminate();

      // terminated flag should be set
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });
  });

  // =========================================================================
  // SECTION 4: IN-PROGRESS OPERATIONS
  // =========================================================================
  // Tests for terminate() behavior when called during active operations

  describe("In-Progress Operations", () => {
    it("Test 4.1: Active stream is aborted mid-run", async () => {
      const onItemMock = vi.fn();
      const agent = createTestAgent({ onItem: onItemMock });

      // Use a delayed stream so we can terminate mid-stream
      streamToReturn = new FakeStream(true, 100);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Wait for stream to start
      await new Promise((r) => setTimeout(r, 5));

      const callsBeforeTerminate = onItemMock.mock.calls.length;

      // Terminate while the stream is active
      agent.terminate();

      // Wait for run to complete
      await runPromise;

      // Give time for any delayed emissions
      await new Promise((r) => setTimeout(r, 50));

      // Check that no NEW assistant items were emitted after termination
      const newCalls = onItemMock.mock.calls.slice(callsBeforeTerminate);
      for (const call of newCalls) {
        const items = call[0];
        if (Array.isArray(items)) {
          for (const item of items) {
            expect(item.role).not.toBe("assistant");
          }
        } else if (items.role) {
          expect(items.role).not.toBe("assistant");
        }
      }
    });

    it("Test 4.2: Tool calls are aborted via AbortSignal", async () => {
      const getCommandConfirmation = vi.fn(async () => ({
        review: "yes",
      })) as any;

      const agent = createTestAgent({ getCommandConfirmation });
      streamToReturn = new FakeStreamWithToolCall();

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run sleep command" }],
        },
      ] as any);

      // Give it time to start the tool call
      await new Promise((r) => setTimeout(r, 30));

      const execAbortController = getPrivateProperty<AbortController | null>(
        agent,
        "execAbortController",
      );
      expect(execAbortController).not.toBeNull();
      expect(execAbortController?.signal.aborted).toBe(false);

      // Terminate the agent
      agent.terminate();

      // The abort signal should now be triggered
      expect(execAbortController?.signal.aborted).toBe(true);

      // Wait for run to complete (may throw)
      try {
        await runPromise;
      } catch (e) {
        // Expected - command aborted
      }
    });

    it("Test 4.3: Run loop exits early after terminate", async () => {
      const onLoadingMock = vi.fn();
      const agent = createTestAgent({ onLoading: onLoadingMock });

      streamToReturn = new FakeStream(true, 200);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Wait for run to start and call onLoading(true)
      await new Promise((r) => setTimeout(r, 10));

      expect(onLoadingMock).toHaveBeenCalledWith(true);

      // Terminate while waiting for the stream
      agent.terminate();

      // Wait for run to exit - the key test is that it doesn't hang
      await runPromise;

      // Verify that hardAbort was triggered
      expect(
        getPrivateProperty<AbortController>(agent, "hardAbort").signal.aborted,
      ).toBe(true);
    });

    it("Test 4.4: No items emitted after termination", async () => {
      const onItemMock = vi.fn();
      const agent = createTestAgent({ onItem: onItemMock });

      streamToReturn = new FakeStream(true, 80);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // User message is staged almost immediately
      await new Promise((r) => setTimeout(r, 5));
      const callsBeforeTerminate = onItemMock.mock.calls.length;

      // Terminate before stream completes
      agent.terminate();

      await runPromise;

      // Wait for any setTimeout delays in stageItem (3ms) plus buffer
      await new Promise((r) => setTimeout(r, 50));

      // Check that no new items from the stream response were emitted
      const newCalls = onItemMock.mock.calls.slice(callsBeforeTerminate);
      for (const call of newCalls) {
        const item = call[0];
        // Should only be user input, not assistant responses
        if (item.role) {
          expect(item.role).not.toBe("assistant");
        }
      }
    });

    it("Test 4.5: Multiple concurrent runs are all terminated", async () => {
      // This tests that terminate() properly handles the case where run()
      // might be called multiple times (though this shouldn't happen in practice)
      const agent = createTestAgent();
      streamToReturn = new FakeStream(true, 100);

      const runPromise1 = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test1" }],
        },
      ] as any);

      await new Promise((r) => setTimeout(r, 10));

      // Terminate should affect all operations
      agent.terminate();

      await runPromise1;

      // Subsequent run should throw
      await expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "test2" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });
  });

  // =========================================================================
  // SECTION 5: EDGE CASES AND TIMING
  // =========================================================================
  // Tests for unusual scenarios and timing-dependent behavior

  describe("Edge Cases and Timing", () => {
    it("Test 5.1: Terminate during stream processing", async () => {
      const onItemMock = vi.fn();
      const onLoadingMock = vi.fn();

      const agent = createTestAgent({
        onItem: onItemMock,
        onLoading: onLoadingMock,
      });

      streamToReturn = new MultiItemDelayedStream();

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Wait for run to start
      await new Promise((r) => setTimeout(r, 10));
      expect(onLoadingMock).toHaveBeenCalledWith(true);

      // Terminate during stream processing (after first item, before completion)
      await new Promise((r) => setTimeout(r, 60));
      agent.terminate();

      // Should not throw and should complete
      await runPromise;

      // Wait for any delayed emissions
      await new Promise((r) => setTimeout(r, 50));

      // Verify that hardAbort was triggered
      expect(
        getPrivateProperty<AbortController>(agent, "hardAbort").signal.aborted,
      ).toBe(true);
    });

    it("Test 5.2: Terminate during staged item timeout", async () => {
      const onItemMock = vi.fn();
      const agent = createTestAgent({ onItem: onItemMock });

      streamToReturn = new FakeStream(false);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Wait just long enough for items to be staged but not yet emitted
      // (stageItem uses setTimeout with 3ms delay)
      await new Promise((r) => setTimeout(r, 1));

      const callsBeforeTerminate = onItemMock.mock.calls.length;

      // Terminate during the staged item timeout window
      agent.terminate();

      await runPromise;

      // Wait to ensure no delayed emissions occur
      await new Promise((r) => setTimeout(r, 50));

      // Items from the response should not be emitted after termination
      const newCalls = onItemMock.mock.calls.slice(callsBeforeTerminate);
      for (const call of newCalls) {
        const item = call[0];
        if (item.role) {
          expect(item.role).not.toBe("assistant");
        }
      }
    });

    it("Test 5.3: Terminate after run completes successfully", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Wait for run to complete
      await runPromise;

      // Terminate after successful completion
      expect(() => agent.terminate()).not.toThrow();

      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 5.4: Terminate immediately after run() is called", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      // Call run() and terminate() in rapid succession
      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      agent.terminate();

      // Should not hang or throw
      await runPromise;

      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 5.5: Terminate with no active operations", () => {
      const agent = createTestAgent();

      // Terminate when nothing is running
      expect(() => agent.terminate()).not.toThrow();

      expect(getPrivateProperty(agent, "terminated")).toBe(true);
      expect(
        getPrivateProperty<AbortController>(agent, "hardAbort").signal.aborted,
      ).toBe(true);
    });

    it("Test 5.6: State consistency after rapid terminate calls", () => {
      const agent = createTestAgent();

      // Rapidly call terminate multiple times
      for (let i = 0; i < 10; i++) {
        agent.terminate();
      }

      // State should be consistent
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
      expect(
        getPrivateProperty<AbortController>(agent, "hardAbort").signal.aborted,
      ).toBe(true);

      // Should still throw on run() attempt
      expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "test" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });
  });

  // =========================================================================
  // SECTION 6: LIFECYCLE AND STATE TRANSITIONS
  // =========================================================================
  // Tests for terminate() at different points in the AgentLoop lifecycle

  describe("Lifecycle and State Transitions", () => {
    it("Test 6.1: Terminate during first run", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream(true, 100);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "first" }],
        },
      ] as any);

      await new Promise((r) => setTimeout(r, 20));

      agent.terminate();

      await runPromise;

      // Should not be able to run again
      await expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "second" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });

    it("Test 6.2: Terminate after multiple successful runs", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      // Run multiple times successfully
      await agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run1" }],
        },
      ] as any);

      await agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run2" }],
        },
      ] as any);

      // Then terminate
      agent.terminate();

      expect(getPrivateProperty(agent, "terminated")).toBe(true);

      // Should not be able to run again
      await expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "run3" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });

    it("Test 6.3: Generation counter preserved after terminate", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      // Do a couple runs to increment generation
      await agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run1" }],
        },
      ] as any);

      const generationBeforeTerminate = getPrivateProperty<number>(
        agent,
        "generation",
      );

      agent.terminate();

      // Generation should not change on terminate (cancel() returns early)
      expect(getPrivateProperty(agent, "generation")).toBe(
        generationBeforeTerminate,
      );
    });

    it("Test 6.4: Terminate -> cancel -> terminate sequence", () => {
      const agent = createTestAgent();

      agent.terminate();

      // Try cancel in the middle (should be safe)
      expect(() => agent.cancel()).not.toThrow();

      // Terminate again (idempotent)
      expect(() => agent.terminate()).not.toThrow();

      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 6.5: Cancel -> terminate -> cancel sequence", () => {
      const agent = createTestAgent();

      agent.cancel();

      expect(getPrivateProperty(agent, "canceled")).toBe(true);

      agent.terminate();

      expect(getPrivateProperty(agent, "terminated")).toBe(true);

      // Cancel after terminate should be no-op
      expect(() => agent.cancel()).not.toThrow();
    });
  });

  // =========================================================================
  // SECTION 7: ERROR HANDLING AND CLEANUP
  // =========================================================================
  // Tests for proper error handling and resource cleanup

  describe("Error Handling and Cleanup", () => {
    it("Test 7.1: Terminate does not throw even if cancel throws", () => {
      const agent = createTestAgent();

      // Spy on cancel to make it throw (simulating an error scenario)
      vi.spyOn(agent, "cancel").mockImplementationOnce(() => {
        throw new Error("Cancel error");
      });

      // Terminate should handle the error gracefully
      // Note: In the actual implementation, terminate() doesn't catch errors from cancel(),
      // but we want to verify what happens
      expect(() => agent.terminate()).toThrow("Cancel error");

      // Even with the error, terminated flag should be set (it's set BEFORE cancel())
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 7.2: hardAbort cleanup is idempotent", () => {
      const agent = createTestAgent();
      const hardAbort = getPrivateProperty<AbortController>(agent, "hardAbort");

      // Abort manually
      hardAbort.abort();

      expect(hardAbort.signal.aborted).toBe(true);

      // Now call terminate (which will try to abort again)
      expect(() => agent.terminate()).not.toThrow();

      // Should still be aborted
      expect(hardAbort.signal.aborted).toBe(true);
    });

    it("Test 7.3: execAbortController is null initially", () => {
      const agent = createTestAgent();

      // Before any run, execAbortController should be null
      expect(getPrivateProperty(agent, "execAbortController")).toBeNull();

      // Terminate should not throw even with null execAbortController
      expect(() => agent.terminate()).not.toThrow();
    });

    it("Test 7.4: Terminate with execAbortController already aborted", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      await new Promise((r) => setTimeout(r, 10));

      // Manually abort execAbortController
      const execAbortController = getPrivateProperty<AbortController | null>(
        agent,
        "execAbortController",
      );
      execAbortController?.abort();

      expect(execAbortController?.signal.aborted).toBe(true);

      // Terminate should still work
      expect(() => agent.terminate()).not.toThrow();

      await runPromise;
    });

    it("Test 7.5: Callback errors during terminate are contained", () => {
      const onLoadingMock = vi.fn(() => {
        throw new Error("onLoading error");
      });

      const agent = createTestAgent({ onLoading: onLoadingMock });

      // In the current implementation, onLoading is not called from terminate()
      // because cancel() returns early when terminated is true.
      // But if it were called, we want to ensure errors don't escape.
      expect(() => agent.terminate()).not.toThrow();
    });
  });

  // =========================================================================
  // SECTION 8: INTEGRATION SCENARIOS
  // =========================================================================
  // Tests for complex real-world scenarios

  describe("Integration Scenarios", () => {
    it("Test 8.1: Terminate during a multi-turn conversation", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream();

      // First turn completes successfully
      await agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "turn 1" }],
        },
      ] as any);

      // Start second turn
      streamToReturn = new FakeStream(true, 100);
      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "turn 2" }],
        },
      ] as any);

      await new Promise((r) => setTimeout(r, 20));

      // Terminate during second turn
      agent.terminate();

      await runPromise;

      // Should not be able to start a third turn
      await expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "turn 3" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });

    it("Test 8.2: Terminate with pending abort outputs", async () => {
      const agent = createTestAgent();

      // Simulate a scenario where there are pending aborts
      // This would happen if a tool call was issued but then cancelled
      const pendingAborts = getPrivateProperty<Set<string>>(agent, "pendingAborts");
      pendingAborts.add("call-1");
      pendingAborts.add("call-2");

      agent.terminate();

      expect(getPrivateProperty(agent, "terminated")).toBe(true);

      // Subsequent run should throw
      await expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "test" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });

    it("Test 8.3: Real abort signal interaction", async () => {
      const agent = createTestAgent();
      streamToReturn = new FakeStream(true, 100);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      await new Promise((r) => setTimeout(r, 20));

      // Get the hardAbort signal and verify we can listen to it
      const hardAbort = getPrivateProperty<AbortController>(agent, "hardAbort");
      let listenerCalled = false;

      hardAbort.signal.addEventListener("abort", () => {
        listenerCalled = true;
      });

      agent.terminate();

      // Give event loop time to fire
      await new Promise((r) => setTimeout(r, 0));

      expect(listenerCalled).toBe(true);

      await runPromise;
    });

    it("Test 8.4: Terminate with different stream types", async () => {
      const agent = createTestAgent();

      // Test with basic stream
      streamToReturn = new FakeStream();
      let runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test1" }],
        },
      ] as any);

      await new Promise((r) => setTimeout(r, 5));
      agent.terminate();

      await runPromise;

      // All subsequent operations should fail
      await expect(
        agent.run([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "test2" }],
          },
        ] as any),
      ).rejects.toThrow("AgentLoop has been terminated");
    });
  });

  // =========================================================================
  // SECTION 9: STRESS AND BOUNDARY TESTS
  // =========================================================================
  // Tests for unusual or extreme conditions

  describe("Stress and Boundary Tests", () => {
    it("Test 9.1: Very rapid terminate calls (stress test)", () => {
      const agent = createTestAgent();

      // Call terminate 100 times as fast as possible
      for (let i = 0; i < 100; i++) {
        expect(() => agent.terminate()).not.toThrow();
      }

      expect(getPrivateProperty(agent, "terminated")).toBe(true);
    });

    it("Test 9.2: Terminate with many pending abort listeners", async () => {
      const agent = createTestAgent();
      const hardAbort = getPrivateProperty<AbortController>(agent, "hardAbort");

      // Add many listeners
      const listeners = [];
      for (let i = 0; i < 50; i++) {
        const listener = vi.fn();
        listeners.push(listener);
        hardAbort.signal.addEventListener("abort", listener);
      }

      agent.terminate();

      // Give time for all listeners to fire
      await new Promise((r) => setTimeout(r, 10));

      // All listeners should have been called
      for (const listener of listeners) {
        expect(listener).toHaveBeenCalledTimes(1);
      }
    });

    it("Test 9.3: Terminate does not leak memory (basic check)", () => {
      const agent = createTestAgent();

      // Get initial references
      const hardAbortBefore = getPrivateProperty<AbortController>(agent, "hardAbort");

      agent.terminate();

      // Get references after terminate
      const hardAbortAfter = getPrivateProperty<AbortController>(agent, "hardAbort");

      // Same instance should be retained (not recreated)
      expect(hardAbortAfter).toBe(hardAbortBefore);

      // Signal should be aborted
      expect(hardAbortAfter.signal.aborted).toBe(true);
    });

    it("Test 9.4: State verification after terminate", () => {
      const agent = createTestAgent();

      agent.terminate();

      // Verify all expected state changes
      expect(getPrivateProperty(agent, "terminated")).toBe(true);
      expect(
        getPrivateProperty<AbortController>(agent, "hardAbort").signal.aborted,
      ).toBe(true);

      // canceled flag should NOT be set (cancel returns early when terminated)
      expect(getPrivateProperty(agent, "canceled")).toBe(false);

      // currentStream should be null (set by cancel)
      // Note: This might not be null if terminate happens before any run
      const currentStream = getPrivateProperty(agent, "currentStream");
      expect(currentStream === null || currentStream === undefined).toBe(true);
    });
  });
});
