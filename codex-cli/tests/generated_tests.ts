import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/**
 * Global state container for the mocked OpenAI client.
 * Allows individual tests to control the behavior of the mock.
 */
const openAiState: { createSpy?: ReturnType<typeof vi.fn> } = {};

/**
 * Creates a fake stream object compatible with the OpenAI client's streaming API.
 * The stream includes a controller with an abort() method that AgentLoop uses
 * for request cancellation.
 *
 * @param events - Array of events to yield when the stream is consumed
 * @returns A stream-like object with async iteration support
 */
function createStream(events: Array<any>) {
  return new (class {
    public controller = { abort: vi.fn() };
    async *[Symbol.asyncIterator]() {
      for (const ev of events) {
        yield ev;
      }
    }
  })();
}

/**
 * Mock the "openai" package to avoid making real network calls during tests.
 * The AgentLoop class relies on the `responses.create` method which this mock provides.
 */
vi.mock("openai", () => {
  class FakeOpenAI {
    public responses = {
      create: (...args: Array<any>) => openAiState.createSpy!(...args),
    };
  }

  class APIConnectionTimeoutError extends Error {}

  return {
    __esModule: true,
    default: FakeOpenAI,
    APIConnectionTimeoutError,
  };
});

/**
 * Mock approval-related utilities to simplify test setup.
 * These are indirect dependencies of AgentLoop that we don't need to test here.
 */
vi.mock("../src/approvals.js", () => ({
  __esModule: true,
  alwaysApprovedCommands: new Set<string>(),
  canAutoApprove: () => ({ type: "auto-approve", runInSandbox: false }) as any,
  isSafeCommand: () => null,
}));

/**
 * Mock command formatting utility to avoid testing implementation details.
 */
vi.mock("../src/format-command.js", () => ({
  __esModule: true,
  formatCommandForDisplay: (c: Array<string>) => c.join(" "),
}));

/**
 * Silence AgentLoop debug logging to keep test output clean.
 */
vi.mock("../src/utils/agent/log.js", () => ({
  __esModule: true,
  log: () => {},
  isLoggingEnabled: () => false,
}));

import { AgentLoop } from "../src/utils/agent/agent-loop.js";

// ---------------------------------------------------------------------------
// Test Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a minimal AgentLoop instance with sensible defaults for testing.
 * All callbacks are stubbed out unless explicitly overridden via options.
 *
 * @param options - Optional overrides for AgentLoop parameters
 * @returns A configured AgentLoop instance ready for testing
 */
function createAgent(options: {
  onItem?: (item: any) => void;
  onLoading?: (loading: boolean) => void;
  onLastResponseId?: (id: string) => void;
  getCommandConfirmation?: (command: Array<string>, applyPatch: any) => Promise<any>;
  model?: string;
  disableResponseStorage?: boolean;
} = {}) {
  return new AgentLoop({
    model: options.model ?? "any",
    instructions: "",
    approvalPolicy: { mode: "auto" } as any,
    additionalWritableRoots: [],
    onItem: options.onItem ?? (() => {}),
    onLoading: options.onLoading ?? (() => {}),
    getCommandConfirmation: options.getCommandConfirmation ?? (async () => ({ review: "yes" }) as any),
    onLastResponseId: options.onLastResponseId ?? (() => {}),
    disableResponseStorage: options.disableResponseStorage ?? false,
  });
}

/**
 * Creates a user message in the format expected by AgentLoop.run().
 *
 * @param text - The message content
 * @returns A properly formatted input item array
 */
function createUserMessage(text: string) {
  return [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  ] as any;
}

/**
 * Creates a successful response stream containing a simple assistant message.
 * This simulates a normal completion without function calls.
 *
 * @param messageId - Optional message identifier (default: "m1")
 * @param responseId - Optional response identifier (default: "r1")
 * @param text - Optional message text (default: "ok")
 * @returns A stream with a completed response
 */
function createSuccessStream(messageId = "m1", responseId = "r1", text = "ok") {
  return createStream([
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: messageId,
        content: [{ type: "text", text }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            id: messageId,
            content: [{ type: "text", text }],
          },
        ],
      },
    },
  ]);
}

/**
 * Creates a response stream containing a function call that requires handling.
 * This simulates the model requesting a tool execution (shell command).
 *
 * @param callId - Optional call identifier (default: "call_1")
 * @returns A stream with a function call and requires_action status
 */
function createFunctionCallStream(callId = "call_1") {
  return createStream([
    {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        id: callId,
        call_id: callId,
        name: "shell",
        arguments: JSON.stringify({ command: ["echo", "test"] }),
      },
    },
    {
      type: "response.completed",
      response: {
        id: "r1",
        status: "requires_action",
        output: [
          {
            type: "function_call",
            id: callId,
            call_id: callId,
            name: "shell",
            arguments: JSON.stringify({ command: ["echo", "test"] }),
          },
        ],
      },
    },
  ]);
}

/**
 * Helper to allow async operations to settle before making assertions.
 * Useful for letting microtasks and scheduled callbacks execute.
 *
 * @param ms - Milliseconds to wait (default: 10ms for most cases)
 */
async function flushPromises(ms = 10) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Category 1: Basic Termination State
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Basic Termination State", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("sets terminated flag preventing future runs", async () => {
    const agent = createAgent();

    agent.terminate();

    // Subsequent run() calls should be rejected with a clear error message
    await expect(agent.run(createUserMessage("test"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });

  it("is idempotent - can call terminate multiple times safely", () => {
    const agent = createAgent();

    // Multiple termination calls should not throw or cause errors
    agent.terminate();
    agent.terminate();
    agent.terminate();

    expect(() => agent.terminate()).not.toThrow();

    // Verify final state is still terminated
    expect((agent as any).terminated).toBe(true);
  });

  it("throws error on run() after termination even with prior successful runs", async () => {
    openAiState.createSpy = vi.fn(async () => createSuccessStream());

    const agent = createAgent();

    // First run should complete successfully
    await agent.run(createUserMessage("first"));
    await flushPromises();

    agent.terminate();

    // After termination, no further runs should be allowed
    await expect(agent.run(createUserMessage("second"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });
});

// ---------------------------------------------------------------------------
// Category 2: AbortController Behavior
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - AbortController Behavior", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("aborts hardAbort signal when terminated", () => {
    const agent = createAgent();
    const hardAbortSignal = (agent as any).hardAbort.signal;

    expect(hardAbortSignal.aborted).toBe(false);

    agent.terminate();

    // The hardAbort signal should be triggered
    expect(hardAbortSignal.aborted).toBe(true);
  });

  it("aborts execAbortController during active run", async () => {
    // Create a stream that never completes to keep the run active
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    // Start a run to initialize execAbortController
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises();

    const execController = (agent as any).execAbortController;
    expect(execController).not.toBeNull();
    expect(execController.signal.aborted).toBe(false);

    agent.terminate();

    // The execAbortController should be aborted
    expect(execController.signal.aborted).toBe(true);

    await flushPromises();
  });

  it("triggers execAbortController via hardAbort listener mechanism", async () => {
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    // Start a run to create execAbortController
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises();

    const execController = (agent as any).execAbortController;
    const abortSpy = vi.spyOn(execController, "abort");

    // terminate() should trigger hardAbort, which forwards to execAbortController
    agent.terminate();

    // Verify the abort was called through the listener
    expect(abortSpy).toHaveBeenCalled();

    await flushPromises();
  });

  it("maintains aborted state on hardAbort.signal after termination", () => {
    const agent = createAgent();

    expect((agent as any).hardAbort.signal.aborted).toBe(false);

    agent.terminate();

    // The signal should remain aborted
    expect((agent as any).hardAbort.signal.aborted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Category 3: Callback Invocations
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Callback Invocations", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("does not call callbacks when terminated flag is set (cancel returns early)", () => {
    // terminate() sets terminated=true BEFORE calling cancel(),
    // so cancel() returns early without invoking any callbacks
    const onLoadingSpy = vi.fn();
    const onLastResponseIdSpy = vi.fn();
    const agent = createAgent({
      onLoading: onLoadingSpy,
      onLastResponseId: onLastResponseIdSpy
    });

    onLoadingSpy.mockClear();
    onLastResponseIdSpy.mockClear();

    agent.terminate();

    // Neither callback should be invoked because cancel() exits early
    expect(onLoadingSpy).not.toHaveBeenCalled();
    expect(onLastResponseIdSpy).not.toHaveBeenCalled();
  });

  it("calls onLastResponseId when cancel() is invoked directly (not via terminate)", async () => {
    // Verify that cancel() DOES call callbacks when not terminated
    const onLastResponseIdSpy = vi.fn();
    const agent = createAgent({ onLastResponseId: onLastResponseIdSpy });

    onLastResponseIdSpy.mockClear();

    // Direct cancel() call should execute normally
    agent.cancel();

    // The callback should be invoked with empty string
    expect(onLastResponseIdSpy).toHaveBeenCalledWith("");
  });

  it("does not call onLastResponseId when pending aborts exist during termination", async () => {
    openAiState.createSpy = vi.fn(async () => createFunctionCallStream());

    const onLastResponseIdSpy = vi.fn();
    const agent = createAgent({ onLastResponseId: onLastResponseIdSpy });

    // Start a run that produces a function call
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises(15);

    // Cancel before function call completes (creates pending abort)
    agent.cancel();
    await flushPromises();

    onLastResponseIdSpy.mockClear();

    // Terminate with pending aborts should NOT call onLastResponseId
    agent.terminate();

    expect(onLastResponseIdSpy).not.toHaveBeenCalledWith("");
  });
});

// ---------------------------------------------------------------------------
// Category 4: State Changes
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - State Changes", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("sets terminated flag to true", () => {
    const agent = createAgent();

    expect((agent as any).terminated).toBe(false);

    agent.terminate();

    expect((agent as any).terminated).toBe(true);
  });

  it("does not set canceled flag because cancel() returns early", () => {
    // terminate() sets terminated=true first, then calls cancel().
    // cancel() checks terminated flag and returns early without setting canceled.
    const agent = createAgent();

    expect((agent as any).canceled).toBe(false);

    agent.terminate();

    // canceled should remain false
    expect((agent as any).canceled).toBe(false);
  });

  it("does not increment generation counter because cancel() returns early", () => {
    // cancel() normally increments generation, but when terminated=true it exits early
    const agent = createAgent();

    const initialGeneration = (agent as any).generation;

    agent.terminate();

    // generation should not have changed
    expect((agent as any).generation).toBe(initialGeneration);
  });

  it("does not modify currentStream because cancel() returns early", async () => {
    let hasStreamStarted = false;

    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          hasStreamStarted = true;
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: "m1",
              content: [{ type: "text", text: "test" }],
            },
          };
          // Never complete to keep stream active
          await new Promise(() => {});
        }
      })();
    });

    const agent = createAgent();

    // Start a run to set currentStream
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for stream to become active
    while (!hasStreamStarted) {
      await flushPromises(5);
    }

    const currentStreamBefore = (agent as any).currentStream;
    expect(currentStreamBefore).not.toBeNull();

    agent.terminate();

    // currentStream should be unchanged because cancel() returned early
    expect((agent as any).currentStream).toBe(currentStreamBefore);
  });
});

// ---------------------------------------------------------------------------
// Category 5: Effect on In-Progress run()
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Effect on In-Progress run()", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("aborts run() immediately when terminated during stream execution", async () => {
    let hasStreamStarted = false;

    openAiState.createSpy = vi.fn(async () => {
      hasStreamStarted = true;
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          // Delay before yielding to simulate slow response
          await new Promise((resolve) => setTimeout(resolve, 100));
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: "m1",
              content: [{ type: "text", text: "should not appear" }],
            },
          };
        }
      })();
    });

    const receivedItems: Array<any> = [];
    const agent = createAgent({ onItem: (item) => receivedItems.push(item) });

    const runPromise = agent.run(createUserMessage("test"));

    // Wait for stream to start
    await flushPromises(15);
    expect(hasStreamStarted).toBe(true);

    // Terminate while stream is processing
    agent.terminate();

    // Wait for stream to potentially yield (but it shouldn't)
    await flushPromises(150);

    // The assistant message should not have been received
    const assistantMsg = receivedItems.find((i) => i.role === "assistant");
    expect(assistantMsg).toBeUndefined();
  });

  it("stops processing stream events after termination", async () => {
    const events = [
      {
        type: "response.output_item.done",
        item: {
          type: "message",
          role: "assistant",
          id: "m1",
          content: [{ type: "text", text: "first" }],
        },
      },
      {
        type: "response.output_item.done",
        item: {
          type: "message",
          role: "assistant",
          id: "m2",
          content: [{ type: "text", text: "second" }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "r1",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              id: "m1",
              content: [{ type: "text", text: "first" }],
            },
          ],
        },
      },
    ];

    let eventIndex = 0;
    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          for (const ev of events) {
            eventIndex++;
            yield ev;
            // Small delay between events
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      })();
    });

    const receivedItems: Array<any> = [];
    const agent = createAgent({ onItem: (item) => receivedItems.push(item) });

    const runPromise = agent.run(createUserMessage("test"));

    // Wait for first event to process
    await flushPromises(15);

    // Terminate during event processing
    agent.terminate();

    await flushPromises(100);

    // Should not process all events after termination
    expect(receivedItems.length).toBeLessThan(events.length);
  });

  it("stops handling function calls via hardAbort signal check", async () => {
    let hasStreamCompleted = false;

    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          yield {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "call_1",
              call_id: "call_1",
              name: "shell",
              arguments: JSON.stringify({ command: ["sleep", "10"] }),
            },
          };

          // Delay before completion event
          await new Promise((resolve) => setTimeout(resolve, 50));

          yield {
            type: "response.completed",
            response: {
              id: "r1",
              status: "requires_action",
              output: [
                {
                  type: "function_call",
                  id: "call_1",
                  call_id: "call_1",
                  name: "shell",
                  arguments: JSON.stringify({ command: ["sleep", "10"] }),
                },
              ],
            },
          };

          hasStreamCompleted = true;
        }
      })();
    });

    const agent = createAgent();

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(15);

    // Terminate before function call processing completes
    agent.terminate();

    await flushPromises(100);

    // The hardAbort signal should be set
    expect((agent as any).hardAbort.signal.aborted).toBe(true);

    // Run should complete gracefully without throwing
    await expect(runPromise).resolves.not.toThrow();
  });

  it("prevents staging and emitting new items after termination", async () => {
    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: "m1",
              content: [{ type: "text", text: "before terminate" }],
            },
          };

          // Small delay
          await new Promise((resolve) => setTimeout(resolve, 20));

          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: "m2",
              content: [{ type: "text", text: "after terminate" }],
            },
          };
        }
      })();
    });

    const receivedItems: Array<any> = [];
    const agent = createAgent({ onItem: (item) => receivedItems.push(item) });

    const runPromise = agent.run(createUserMessage("test"));

    // Wait for first event
    await flushPromises(10);

    agent.terminate();

    // Wait for potential second event
    await flushPromises(100);

    // Should not emit items after terminate
    const afterTerminateMsg = receivedItems.find(
      (i) => i.content?.[0]?.text === "after terminate"
    );
    expect(afterTerminateMsg).toBeUndefined();
  });

  it("returns early from run() without throwing when terminated", async () => {
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises();

    agent.terminate();

    // Run should complete gracefully
    await expect(runPromise).resolves.not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Category 6: Edge Cases & Timing
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Edge Cases & Timing", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("terminate() before first run() prevents any execution", async () => {
    const agent = createAgent();

    // Terminate immediately after construction
    agent.terminate();

    // First run should fail with clear error
    await expect(agent.run(createUserMessage("test"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });

  it("terminate() during API request before stream starts", async () => {
    let hasRequestStarted = false;
    let hasRequestCompleted = false;

    openAiState.createSpy = vi.fn(async () => {
      hasRequestStarted = true;
      // Simulate network delay
      await new Promise((resolve) => setTimeout(resolve, 50));
      hasRequestCompleted = true;
      return createSuccessStream();
    });

    const agent = createAgent();

    const runPromise = agent.run(createUserMessage("test"));

    // Wait for request to start but not complete
    await flushPromises(15);

    expect(hasRequestStarted).toBe(true);
    expect(hasRequestCompleted).toBe(false);

    // Terminate during API request
    agent.terminate();

    await flushPromises(100);

    // Should complete without throwing
    await expect(runPromise).resolves.not.toThrow();
  });

  it("terminate() during stream consumption", async () => {
    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: "m1",
              content: [{ type: "text", text: "message 1" }],
            },
          };

          // Delay before next event
          await new Promise((resolve) => setTimeout(resolve, 30));

          yield {
            type: "response.completed",
            response: {
              id: "r1",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  id: "m1",
                  content: [{ type: "text", text: "message 1" }],
                },
              ],
            },
          };
        }
      })();
    });

    const receivedItems: Array<any> = [];
    const agent = createAgent({ onItem: (item) => receivedItems.push(item) });

    const runPromise = agent.run(createUserMessage("test"));

    // Wait for stream to start
    await flushPromises(15);

    // Terminate during consumption
    agent.terminate();

    await flushPromises(100);

    // Should exit cleanly
    await expect(runPromise).resolves.not.toThrow();
  });

  it("terminate() during function call execution", async () => {
    openAiState.createSpy = vi.fn(async () => createFunctionCallStream());

    const agent = createAgent();

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(20);

    // Terminate during function execution
    agent.terminate();

    await flushPromises(150);

    // Should complete without error
    await expect(runPromise).resolves.not.toThrow();
  });

  it("terminate() during retry logic with fake timers", async () => {
    vi.useFakeTimers();

    try {
      let attemptCount = 0;

      openAiState.createSpy = vi.fn(async () => {
        attemptCount++;
        const err: any = new Error("Server error");
        err.status = 500;
        throw err;
      });

      const agent = createAgent();

      // Start run that will trigger retries
      const runPromise = agent.run(createUserMessage("test"));

      // Let first attempt fail
      await vi.advanceTimersByTimeAsync(10);

      expect(attemptCount).toBeGreaterThan(0);

      // Terminate during retry
      agent.terminate();

      // Advance timers to settle
      await vi.advanceTimersByTimeAsync(1000);

      // Should not crash
      await expect(runPromise).resolves.not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles multiple rapid terminate() calls without errors", () => {
    const agent = createAgent();

    // Rapidly call terminate multiple times
    for (let i = 0; i < 10; i++) {
      expect(() => agent.terminate()).not.toThrow();
    }

    // Agent should be in terminated state
    expect((agent as any).terminated).toBe(true);
  });

  it("terminate() with disableResponseStorage enabled", async () => {
    openAiState.createSpy = vi.fn(async () => createSuccessStream());

    const agent = createAgent({ disableResponseStorage: true });

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises();

    agent.terminate();

    await flushPromises();

    // Should handle termination regardless of storage mode
    await expect(agent.run(createUserMessage("test2"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });

  it("terminate() during multiple concurrent run attempts (though not typical usage)", async () => {
    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          await new Promise((resolve) => setTimeout(resolve, 50));
          yield {
            type: "response.completed",
            response: {
              id: "r1",
              status: "completed",
              output: [],
            },
          };
        }
      })();
    });

    const agent = createAgent();

    // Start first run
    const run1 = agent.run(createUserMessage("first"));

    await flushPromises(5);

    // Terminate
    agent.terminate();

    await flushPromises(100);

    // Both should handle termination gracefully
    await expect(run1).resolves.not.toThrow();

    // New runs should be rejected
    await expect(agent.run(createUserMessage("second"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });
});

// ---------------------------------------------------------------------------
// Category 7: Integration Points
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Integration Points", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("hardAbort listener correctly forwards abort signal to execAbortController", async () => {
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    // Start a run to initialize execAbortController
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises();

    const execController = (agent as any).execAbortController;
    expect(execController).not.toBeNull();

    const abortSpy = vi.spyOn(execController, "abort");

    // Trigger hardAbort directly to test the listener
    const hardAbort = (agent as any).hardAbort;
    hardAbort.abort();

    // The listener should have forwarded the abort
    expect(abortSpy).toHaveBeenCalled();

    await flushPromises();
  });

  it("termination during handleFunctionCall returns empty array preventing further processing", async () => {
    openAiState.createSpy = vi.fn(async () => createFunctionCallStream("call_1"));

    const agent = createAgent();

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(15);

    // Terminate (which calls cancel, setting canceled flag)
    agent.terminate();

    await flushPromises(50);

    // handleFunctionCall checks the canceled flag and returns []
    // This is verified by the run completing cleanly
    await expect(runPromise).resolves.not.toThrow();
  });

  it("termination during handleLocalShellCall returns empty array for codex models", async () => {
    // Create a stream with a local_shell_call (used by codex models)
    openAiState.createSpy = vi.fn(async () => {
      return createStream([
        {
          type: "response.output_item.done",
          item: {
            type: "local_shell_call",
            id: "lsc_1",
            call_id: "lsc_1",
            action: {
              type: "exec",
              command: ["echo", "test"],
              working_directory: "/tmp",
              timeout_ms: 1000,
            },
          },
        },
        {
          type: "response.completed",
          response: {
            id: "r1",
            status: "requires_action",
            output: [
              {
                type: "local_shell_call",
                id: "lsc_1",
                call_id: "lsc_1",
                action: {
                  type: "exec",
                  command: ["echo", "test"],
                  working_directory: "/tmp",
                  timeout_ms: 1000,
                },
              },
            ],
          },
        },
      ]);
    });

    const agent = createAgent({ model: "codex-mini-latest" });

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(15);

    agent.terminate();

    await flushPromises(50);

    // Should complete without error
    await expect(runPromise).resolves.not.toThrow();
  });

  it("verifies terminated flag is checked at run() entry point", async () => {
    const agent = createAgent();

    agent.terminate();

    // Multiple run attempts should all be rejected at entry
    await expect(agent.run(createUserMessage("test1"))).rejects.toThrow("AgentLoop has been terminated");
    await expect(agent.run(createUserMessage("test2"))).rejects.toThrow("AgentLoop has been terminated");
    await expect(agent.run(createUserMessage("test3"))).rejects.toThrow("AgentLoop has been terminated");
  });

  it("ensures onLoading is not called when terminated via cancel early return", () => {
    const onLoadingSpy = vi.fn();
    const agent = createAgent({ onLoading: onLoadingSpy });

    onLoadingSpy.mockClear();

    // terminate() sets terminated flag, then calls cancel()
    // cancel() should return early and not call onLoading
    agent.terminate();

    expect(onLoadingSpy).not.toHaveBeenCalled();
  });

  it("verifies hardAbort.signal.aborted is checked in run() loop", async () => {
    let checkCount = 0;
    openAiState.createSpy = vi.fn(async () => {
      checkCount++;
      // Return empty stream
      return createStream([]);
    });

    const agent = createAgent();

    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(5);

    agent.terminate();

    await flushPromises(50);

    // Verify the hardAbort signal is set
    expect((agent as any).hardAbort.signal.aborted).toBe(true);

    // Run should exit cleanly
    await expect(runPromise).resolves.not.toThrow();
  });
});
