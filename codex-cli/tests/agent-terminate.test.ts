import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Comprehensive test suite for AgentLoop.terminate() method
//
// The terminate() method (lines 248-257 in agent-loop.ts) performs three key actions:
// 1. Sets terminated flag to true (prevents further use)
// 2. Aborts the hardAbort controller (signals all operations to stop)
// 3. Calls cancel() to cleanup in-progress operations
//
// After terminate(), the instance should be completely unusable and run() should throw.
// NOTE: Because terminate() sets terminated=true before calling cancel(), and cancel()
// returns early if terminated is true, cancel() essentially becomes a no-op when called
// from terminate(). The actual cleanup happens through the hardAbort signal.
// ---------------------------------------------------------------------------

// Fake stream classes that can be controlled for testing different scenarios
class FakeStream {
  public controller = { abort: vi.fn() };
  private _shouldDelay: boolean;
  private _delayMs: number;

  constructor(shouldDelay = false, delayMs = 100) {
    this._shouldDelay = shouldDelay;
    this._delayMs = delayMs;
  }

  async *[Symbol.asyncIterator]() {
    // Optionally delay to allow terminate to be called mid-stream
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

// Stream that includes a function call (tool call) to test abort signal propagation
class FakeStreamWithToolCall {
  public controller = { abort: vi.fn() };

  async *[Symbol.asyncIterator]() {
    // First emit a function call item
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

// Mock the OpenAI SDK with controllable stream behavior
let streamToReturn: any = null;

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

// Stub approvals / formatting helpers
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

// Mock the exec command handler to prevent actual shell execution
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
    // If signal is aborted, throw immediately
    if (signal?.aborted) {
      throw new Error("Command aborted");
    }

    // Otherwise simulate a long-running command
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        resolve({
          outputText: "Command output",
          metadata: { exit_code: 0, duration_seconds: 1 },
          additionalItems: [],
        });
      }, 5000);

      if (signal) {
        signal.addEventListener("abort", () => {
          clearTimeout(timeout);
          reject(new Error("Command aborted"));
        });
      }
    });
  },
}));

// Import the module under test after mocks are set up
import { AgentLoop } from "../src/utils/agent/agent-loop.js";

describe("AgentLoop.terminate()", () => {
  beforeEach(() => {
    // Reset the stream to return between tests
    streamToReturn = null;
  });

  // =========================================================================
  // BASIC TERMINATION
  // =========================================================================

  describe("Basic Termination", () => {
    it("Test 1: Sets terminated flag to true", () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Access the private terminated flag via reflection for testing
      const getTerminated = () => (agent as any).terminated;

      expect(getTerminated()).toBe(false);

      agent.terminate();

      // After terminate, the terminated flag should be true
      expect(getTerminated()).toBe(true);
    });

    it("Test 2: Idempotency - multiple terminate() calls are safe", () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Call terminate multiple times - should not throw or cause issues
      expect(() => {
        agent.terminate();
        agent.terminate();
        agent.terminate();
      }).not.toThrow();

      // Terminated flag should still be true
      expect((agent as any).terminated).toBe(true);
    });

    it("Test 3: run() throws error after terminate()", async () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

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
  });

  // =========================================================================
  // ABORT SIGNAL BEHAVIOR
  // =========================================================================

  describe("Abort Signal Behavior", () => {
    it("Test 4: hardAbort.signal.aborted becomes true", () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      const hardAbort = (agent as any).hardAbort as AbortController;

      expect(hardAbort.signal.aborted).toBe(false);

      agent.terminate();

      // After terminate, hardAbort signal should be aborted
      expect(hardAbort.signal.aborted).toBe(true);
    });

    it("Test 5: execAbortController is aborted via hardAbort listener", async () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      streamToReturn = new FakeStream();

      // Start a run to create an execAbortController
      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Give it a moment to initialize
      await new Promise((r) => setTimeout(r, 10));

      const execAbortController = (agent as any)
        .execAbortController as AbortController | null;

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

    it("Test 6: Abort signal propagates to in-progress operations", async () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: vi.fn(),
      });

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

      // Terminate should propagate abort to the tool call
      agent.terminate();

      // The run should complete without hanging (may throw due to abort rejection)
      // We don't care about the result, just that it doesn't hang
      try {
        await runPromise;
      } catch (e) {
        // Expected - command may be aborted and reject
      }

      // Verify the hardAbort signal is aborted
      expect((agent as any).hardAbort.signal.aborted).toBe(true);
    });
  });

  // =========================================================================
  // INTEGRATION WITH cancel()
  // =========================================================================

  describe("Integration with cancel()", () => {
    it("Test 7: cancel() is called by terminate()", () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Spy on cancel method to verify it's called
      const cancelSpy = vi.spyOn(agent, "cancel");

      agent.terminate();

      // cancel() should have been called by terminate()
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    it("Test 8: terminated flag prevents cancel() from executing", () => {
      // Because terminate() sets terminated=true before calling cancel(),
      // cancel() returns early and does NOT set the canceled flag or do other cleanup.
      // This test verifies this behavior.
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      expect((agent as any).canceled).toBe(false);
      expect((agent as any).terminated).toBe(false);

      agent.terminate();

      // Terminated flag is set
      expect((agent as any).terminated).toBe(true);
      // But canceled flag is NOT set because cancel() returns early when terminated is true
      expect((agent as any).canceled).toBe(false);
    });

    it("Test 9: onLoading is NOT called when terminate() calls cancel()", () => {
      // Because cancel() returns early when terminated=true (which terminate() sets first),
      // onLoading(false) is NOT called by the cancel() invocation from terminate().
      const onLoadingMock = vi.fn();

      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: onLoadingMock,
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      agent.terminate();

      // onLoading should NOT be called because cancel() returns early
      expect(onLoadingMock).not.toHaveBeenCalled();
    });

    it("Test 10: Generation counter is NOT incremented by terminate()", () => {
      // Because cancel() returns early when terminated=true,
      // the generation counter is NOT incremented when terminate() is called.
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      const initialGeneration = (agent as any).generation;

      agent.terminate();

      // Generation counter is NOT incremented because cancel() returns early
      expect((agent as any).generation).toBe(initialGeneration);
    });
  });

  // =========================================================================
  // IN-PROGRESS OPERATIONS
  // =========================================================================

  describe("In-Progress Operations", () => {
    it("Test 11: Active stream is aborted mid-run", async () => {
      const onItemMock = vi.fn();

      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: onItemMock,
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Use a delayed stream so we can terminate mid-stream
      streamToReturn = new FakeStream(true, 100);

      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
      ] as any);

      // Wait a bit for the stream to start - but user input is staged immediately
      await new Promise((r) => setTimeout(r, 5));

      // At this point, the user message may have been staged
      // Clear any calls that happened before termination
      const callsBeforeTerminate = onItemMock.mock.calls.length;

      // Terminate while the stream is active
      agent.terminate();

      // Wait for run to complete
      await runPromise;

      // Give time for any delayed emissions from setTimeout
      await new Promise((r) => setTimeout(r, 50));

      // Check that no NEW items were emitted after termination
      // (items from the stream response should not be emitted due to hardAbort check)
      const callsAfterTerminate = onItemMock.mock.calls.length;

      // The only items that might have been emitted are user messages staged before terminate
      // Response items from the stream should be blocked by hardAbort.signal.aborted check
      const newCalls = onItemMock.mock.calls.slice(callsBeforeTerminate);
      for (const call of newCalls) {
        const items = call[0];
        // Should only be user messages, not assistant responses
        if (Array.isArray(items)) {
          for (const item of items) {
            expect(item.role).not.toBe("assistant");
          }
        } else if (items.role) {
          expect(items.role).not.toBe("assistant");
        }
      }
    });

    it("Test 12: Tool calls (shell commands) are aborted via AbortSignal", async () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: vi.fn(),
      });

      streamToReturn = new FakeStreamWithToolCall();

      // Start a run that will attempt to execute a tool call
      const runPromise = agent.run([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "run sleep command" }],
        },
      ] as any);

      // Give it time to start the tool call
      await new Promise((r) => setTimeout(r, 30));

      // Get the execAbortController signal before terminating
      const execAbortController = (agent as any)
        .execAbortController as AbortController | null;
      expect(execAbortController).not.toBeNull();

      const signalAbortedBefore = execAbortController?.signal.aborted;

      // Terminate the agent
      agent.terminate();

      // The abort signal should now be triggered
      expect(execAbortController?.signal.aborted).toBe(true);
      expect(signalAbortedBefore).toBe(false);

      // Wait for run to complete (may throw)
      try {
        await runPromise;
      } catch (e) {
        // Expected - command aborted
      }
    });

    it("Test 13: Run loop exits early after terminate", async () => {
      const onItemMock = vi.fn();
      const onLoadingMock = vi.fn();

      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: onItemMock,
        onLoading: onLoadingMock,
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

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

      // onLoading(true) should have been called at the start of run()
      expect(onLoadingMock).toHaveBeenCalledWith(true);

      // Terminate while waiting for the stream
      agent.terminate();

      // Wait for run to exit - the key test is that it doesn't hang
      await runPromise;

      // Verify that hardAbort was triggered
      expect((agent as any).hardAbort.signal.aborted).toBe(true);

      // The run loop should have exited early due to hardAbort check
      // Whether onLoading(false) was called depends on timing, but the
      // important part is that the run completed without hanging
    });

    it("Test 14: No items emitted after termination", async () => {
      const onItemMock = vi.fn();

      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: onItemMock,
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Use a stream with delay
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
  });

  // =========================================================================
  // EDGE CASES
  // =========================================================================

  describe("Edge Cases", () => {
    it("Test 15: Terminate during stream processing", async () => {
      const onItemMock = vi.fn();
      const onLoadingMock = vi.fn();

      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: onItemMock,
        onLoading: onLoadingMock,
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Create a stream that yields multiple items with delays
      class SlowStream {
        public controller = { abort: vi.fn() };

        async *[Symbol.asyncIterator]() {
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              id: "msg-1",
              role: "assistant",
              content: [{ type: "input_text", text: "First" }],
            },
          } as any;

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

          await new Promise((r) => setTimeout(r, 150));

          yield {
            type: "response.completed",
            response: {
              id: "resp-slow",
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

      streamToReturn = new SlowStream();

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

      // The key test is that terminate doesn't cause errors and the run completes
      await runPromise;

      // Wait for any delayed emissions
      await new Promise((r) => setTimeout(r, 50));

      // Verify that hardAbort was triggered
      expect((agent as any).hardAbort.signal.aborted).toBe(true);

      // The important behavior is that terminate() doesn't cause errors or hangs,
      // and the hardAbort signal properly stops the stream processing
    });

    it("Test 16: Terminate during staged item timeout", async () => {
      const onItemMock = vi.fn();

      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: onItemMock,
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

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
        // Should not be assistant responses
        if (item.role) {
          expect(item.role).not.toBe("assistant");
        }
      }
    });

    it("Test 17: Calling cancel() after terminate is safe", () => {
      const agent = new AgentLoop({
        model: "test-model",
        instructions: "",
        config: { model: "test-model", instructions: "", notify: false },
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      agent.terminate();

      // Calling cancel() after terminate should be a no-op and not throw
      expect(() => {
        agent.cancel();
        agent.cancel();
      }).not.toThrow();

      // The terminated check at the start of cancel() returns early
      expect((agent as any).terminated).toBe(true);
    });
  });
});
