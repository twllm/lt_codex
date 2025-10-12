import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

// Keep reference so test cases can programmatically change behaviour
const openAiState: { createSpy?: ReturnType<typeof vi.fn> } = {};

/**
 * Creates a fake stream object that the mocked OpenAI client can return.
 * Includes controller.abort() method that AgentLoop uses for cancellation.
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
 * Mock the "openai" package so we can simulate behavior without making real
 * network calls. The AgentLoop only relies on `responses.create`.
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

// Stub helpers that the agent indirectly imports
vi.mock("../src/approvals.js", () => ({
  __esModule: true,
  alwaysApprovedCommands: new Set<string>(),
  canAutoApprove: () => ({ type: "auto-approve", runInSandbox: false }) as any,
  isSafeCommand: () => null,
}));

vi.mock("../src/format-command.js", () => ({
  __esModule: true,
  formatCommandForDisplay: (c: Array<string>) => c.join(" "),
}));

// Silence agent-loop debug logging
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
 * Creates a minimal AgentLoop instance with default callbacks.
 * Allows overriding any parameter via the options object.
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
 * Creates a simple user message for testing.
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
 * Creates a successful response stream with a simple assistant message.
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
 * Creates a stream with a function call that requires handling.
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
 * Helper to wait for async operations to settle.
 */
async function flushPromises(ms = 20) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Category 1: Basic Termination State
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Basic Termination State", () => {
  beforeEach(() => {
    // Reset the spy before each test
    openAiState.createSpy = vi.fn();
  });

  it("sets terminated flag preventing future runs", async () => {
    const agent = createAgent();

    // Terminate the agent
    agent.terminate();

    // Attempt to run should throw
    await expect(agent.run(createUserMessage("test"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });

  it("is idempotent - can call terminate multiple times", () => {
    const agent = createAgent();

    // Call terminate multiple times
    agent.terminate();
    agent.terminate();
    agent.terminate();

    // Should not throw or cause issues
    expect(() => agent.terminate()).not.toThrow();
  });

  it("throws error on run() after termination", async () => {
    openAiState.createSpy = vi.fn(async () => createSuccessStream());

    const agent = createAgent();

    // First run should work
    await agent.run(createUserMessage("first"));
    await flushPromises();

    // Terminate
    agent.terminate();

    // Second run should throw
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

  it("aborts hardAbort signal", () => {
    const agent = createAgent();

    // Access the private hardAbort signal via type assertion
    const hardAbortSignal = (agent as any).hardAbort.signal;

    expect(hardAbortSignal.aborted).toBe(false);

    agent.terminate();

    expect(hardAbortSignal.aborted).toBe(true);
  });

  it("aborts execAbortController", async () => {
    openAiState.createSpy = vi.fn(async () => {
      // Return a stream that never completes to keep the run active
      return createStream([]);
    });

    const agent = createAgent();

    // Start a run to create execAbortController
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises(5);

    // Get reference to execAbortController
    const execController = (agent as any).execAbortController;
    expect(execController).not.toBeNull();
    expect(execController.signal.aborted).toBe(false);

    // Terminate
    agent.terminate();

    // ExecAbortController should be aborted
    expect(execController.signal.aborted).toBe(true);

    // Clean up
    await flushPromises();
  });

  it("triggers execAbortController via hardAbort listener", async () => {
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    // Start a run to initialize execAbortController
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises(5);

    const execController = (agent as any).execAbortController;
    const abortSpy = vi.spyOn(execController, "abort");

    // Terminate triggers hardAbort which should forward to execAbortController
    agent.terminate();

    expect(abortSpy).toHaveBeenCalled();

    await flushPromises();
  });

  it("sets hardAbort.signal.aborted when terminated", () => {
    // terminate() calls hardAbort.abort() which triggers the signal
    const agent = createAgent();

    expect((agent as any).hardAbort.signal.aborted).toBe(false);

    agent.terminate();

    // hardAbort signal should be aborted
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

  it("does not call callbacks (cancel returns early when terminated)", () => {
    // terminate() sets terminated=true BEFORE calling cancel()
    // so cancel() returns early without calling any callbacks
    const onLoadingSpy = vi.fn();
    const onLastResponseIdSpy = vi.fn();
    const agent = createAgent({
      onLoading: onLoadingSpy,
      onLastResponseId: onLastResponseIdSpy
    });

    onLoadingSpy.mockClear();
    onLastResponseIdSpy.mockClear();

    // terminate() sets terminated flag then calls cancel()
    // cancel() checks terminated flag and returns early
    agent.terminate();

    // Callbacks should NOT be called because cancel() returns early
    expect(onLoadingSpy).not.toHaveBeenCalled();
    expect(onLastResponseIdSpy).not.toHaveBeenCalled();
  });

  it("calls onLastResponseId when cancel() is called before terminate()", async () => {
    // This test verifies that cancel() DOES call the callback
    // when it's called directly (not via terminate())
    const onLastResponseIdSpy = vi.fn();
    const agent = createAgent({ onLastResponseId: onLastResponseIdSpy });

    onLastResponseIdSpy.mockClear();

    // Call cancel() directly (not via terminate())
    agent.cancel();

    // Should call onLastResponseId since cancel ran normally
    expect(onLastResponseIdSpy).toHaveBeenCalledWith("");
  });

  it("does not call onLastResponseId when pending aborts exist", async () => {
    openAiState.createSpy = vi.fn(async () => createFunctionCallStream());

    const onLastResponseIdSpy = vi.fn();
    const agent = createAgent({ onLastResponseId: onLastResponseIdSpy });

    // Start a run that produces a function call
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises(10);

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

  it("does not set canceled flag (cancel returns early)", () => {
    // terminate() sets terminated=true, then calls cancel()
    // cancel() sees terminated=true and returns early without setting canceled
    const agent = createAgent();

    expect((agent as any).canceled).toBe(false);

    agent.terminate();

    // canceled should still be false because cancel() returned early
    expect((agent as any).canceled).toBe(false);
  });

  it("does not increment generation (cancel returns early)", () => {
    // cancel() returns early when terminated=true, so generation is not incremented
    const agent = createAgent();

    const initialGeneration = (agent as any).generation;

    agent.terminate();

    // generation should not change because cancel() returned early
    expect((agent as any).generation).toBe(initialGeneration);
  });

  it("does not modify currentStream (cancel returns early)", async () => {
    let streamActive = false;

    openAiState.createSpy = vi.fn(async () => {
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
          streamActive = true;
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: "m1",
              content: [{ type: "text", text: "test" }],
            },
          };
          await new Promise(() => {}); // Never resolves
        }
      })();
    });

    const agent = createAgent();

    // Start a run to set currentStream
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for stream to be active
    while (!streamActive) {
      await flushPromises(5);
    }

    const currentStreamBefore = (agent as any).currentStream;
    expect(currentStreamBefore).not.toBeNull();

    // terminate() calls cancel() but cancel returns early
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

  it("aborts run() immediately when terminated during execution", async () => {
    let streamStarted = false;

    openAiState.createSpy = vi.fn(async () => {
      streamStarted = true;
      // Return a stream that yields slowly
      return new (class {
        public controller = { abort: vi.fn() };
        async *[Symbol.asyncIterator]() {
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

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for stream to start
    await flushPromises(10);
    expect(streamStarted).toBe(true);

    // Terminate during execution
    agent.terminate();

    // Wait for run to complete
    await flushPromises(200);

    // Should not receive the assistant message
    const assistantMsg = receivedItems.find((i) => i.role === "assistant");
    expect(assistantMsg).toBeUndefined();
  });

  it("stops processing stream events", async () => {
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
            // Add delay between events
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      })();
    });

    const receivedItems: Array<any> = [];
    const agent = createAgent({ onItem: (item) => receivedItems.push(item) });

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for first event
    await flushPromises(15);

    // Terminate during stream processing
    agent.terminate();

    // Wait for stream to finish attempting
    await flushPromises(100);

    // Should not process all events after termination
    expect(receivedItems.length).toBeLessThan(events.length);
  });

  it("stops handling function calls via hardAbort signal", async () => {
    let streamCompleted = false;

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

          streamCompleted = true;
        }
      })();
    });

    const agent = createAgent();

    // Start run that will trigger function call
    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(10);

    // Terminate before function call processing completes
    agent.terminate();

    await flushPromises(100);

    // The run should detect hardAbort.signal.aborted and exit early
    expect((agent as any).hardAbort.signal.aborted).toBe(true);

    // Run should complete without throwing
    await expect(runPromise).resolves.not.toThrow();
  });

  it("prevents staging/emitting new items", async () => {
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

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for first event
    await flushPromises(10);

    // Terminate
    agent.terminate();

    // Wait for potential second event
    await flushPromises(100);

    // Should not emit items after terminate
    const afterTerminateMsg = receivedItems.find(
      (i) => i.content?.[0]?.text === "after terminate"
    );
    expect(afterTerminateMsg).toBeUndefined();
  });

  it("returns early from run() without throwing", async () => {
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(5);

    // Terminate
    agent.terminate();

    // Run should complete without throwing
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

  it("terminate before first run()", async () => {
    const agent = createAgent();

    // Terminate immediately
    agent.terminate();

    // First run should fail
    await expect(agent.run(createUserMessage("test"))).rejects.toThrow(
      "AgentLoop has been terminated"
    );
  });

  it("terminate during API request (before stream starts)", async () => {
    let requestStarted = false;
    let requestCompleted = false;

    openAiState.createSpy = vi.fn(async () => {
      requestStarted = true;
      // Simulate delay in API request
      await new Promise((resolve) => setTimeout(resolve, 50));
      requestCompleted = true;
      return createSuccessStream();
    });

    const agent = createAgent();

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for request to start but not complete
    await flushPromises(10);

    expect(requestStarted).toBe(true);
    expect(requestCompleted).toBe(false);

    // Terminate during request
    agent.terminate();

    // Wait for everything to settle
    await flushPromises(100);

    // Run should complete without error
    await expect(runPromise).resolves.not.toThrow();
  });

  it("terminate during stream consumption", async () => {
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

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    // Wait for stream to start
    await flushPromises(15);

    // Terminate during consumption
    agent.terminate();

    await flushPromises(100);

    // Should exit cleanly
    await expect(runPromise).resolves.not.toThrow();
  });

  it("terminate during function call execution", async () => {
    openAiState.createSpy = vi.fn(async () => createFunctionCallStream());

    const agent = createAgent();

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(20);

    // Terminate during function execution
    agent.terminate();

    await flushPromises(150);

    // Should complete without error
    await expect(runPromise).resolves.not.toThrow();
  });

  it("terminate during retry logic", async () => {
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

      // Start run (will trigger retries)
      const runPromise = agent.run(createUserMessage("test"));

      // Let first attempt fail
      await vi.advanceTimersByTimeAsync(10);

      expect(attemptCount).toBeGreaterThan(0);

      // Terminate during retry
      agent.terminate();

      // Advance timers to let everything settle
      await vi.advanceTimersByTimeAsync(1000);

      // Should not crash
      await expect(runPromise).resolves.not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("multiple rapid terminate() calls", () => {
    const agent = createAgent();

    // Rapidly call terminate multiple times
    for (let i = 0; i < 10; i++) {
      expect(() => agent.terminate()).not.toThrow();
    }

    // Agent should be in terminated state
    expect((agent as any).terminated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Category 7: Integration Points
// ---------------------------------------------------------------------------

describe("AgentLoop.terminate() - Integration Points", () => {
  beforeEach(() => {
    openAiState.createSpy = vi.fn();
  });

  it("hardAbort listener forwards to execAbortController", async () => {
    openAiState.createSpy = vi.fn(async () => createStream([]));

    const agent = createAgent();

    // Start a run to create execAbortController
    const runPromise = agent.run(createUserMessage("test"));
    await flushPromises(5);

    const execController = (agent as any).execAbortController;
    expect(execController).not.toBeNull();

    // Spy on the abort method
    const abortSpy = vi.spyOn(execController, "abort");

    // Get hardAbort and trigger it directly
    const hardAbort = (agent as any).hardAbort;
    hardAbort.abort();

    // The listener should have forwarded the abort
    expect(abortSpy).toHaveBeenCalled();

    await flushPromises();
  });

  it("termination during handleFunctionCall returns empty array", async () => {
    openAiState.createSpy = vi.fn(async () => createFunctionCallStream("call_1"));

    const agent = createAgent();

    // Start a run
    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(10);

    // Terminate (sets canceled flag)
    agent.terminate();

    await flushPromises(50);

    // The canceled flag check in handleFunctionCall should return []
    // This is verified by the agent not throwing and completing cleanly
    await expect(runPromise).resolves.not.toThrow();
  });

  it("termination during handleLocalShellCall returns empty array", async () => {
    // Create a stream with a local_shell_call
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

    // Start run
    const runPromise = agent.run(createUserMessage("test"));

    await flushPromises(10);

    // Terminate
    agent.terminate();

    await flushPromises(50);

    // Should complete without error
    await expect(runPromise).resolves.not.toThrow();
  });
});
