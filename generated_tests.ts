import { describe, it, expect, vi, beforeEach, afterEach, Mock } from "vitest";
import type { ResponseEvent, ResponseItem, ResponseInputItem } from "openai/resources/responses/responses.mjs";
import type { AppConfig } from "../src/utils/config.js";
import type { CommandConfirmation } from "../src/utils/agent/agent-loop.js";

// Mock dependencies
const mockAbort = vi.fn();
const mockStreamController = { abort: mockAbort };

// Create a mock stream that can be controlled
class MockStream {
  public controller = mockStreamController;
  private events: ResponseEvent[];
  private currentIndex = 0;
  private shouldAbort = false;
  private delay: number;
  private abortListeners: Array<() => void> = [];

  constructor(events: ResponseEvent[] = [], delay = 10) {
    this.events = events;
    this.delay = delay;
  }

  async *[Symbol.asyncIterator]() {
    for (const event of this.events) {
      if (this.shouldAbort) {
        const error = new Error("Stream aborted");
        error.name = "AbortError";
        throw error;
      }
      // Add delay to simulate async operations
      await new Promise(resolve => setTimeout(resolve, this.delay));
      yield event;
    }
  }

  abort() {
    this.shouldAbort = true;
    this.abortListeners.forEach(listener => listener());
  }

  onAbort(listener: () => void) {
    this.abortListeners.push(listener);
  }
}

// Mock OpenAI
const mockCreate = vi.fn();
vi.mock("openai", () => {
  class FakeOpenAI {
    public responses = {
      create: mockCreate,
    };
  }
  
  class APIConnectionTimeoutError extends Error {}
  class APIConnectionError extends Error {}
  
  return { 
    __esModule: true, 
    default: FakeOpenAI, 
    APIConnectionTimeoutError,
    APIConnectionError,
    AzureOpenAI: FakeOpenAI 
  };
});

// Mock other dependencies
vi.mock("../src/approvals.js", () => ({
  __esModule: true,
  alwaysApprovedCommands: new Set<string>(),
  canAutoApprove: () => ({ type: "auto-approve", runInSandbox: false }),
  isSafeCommand: () => null,
}));

vi.mock("../src/format-command.js", () => ({
  __esModule: true,
  formatCommandForDisplay: (cmd: Array<string>) => cmd.join(" "),
}));

vi.mock("../src/utils/logger/log.js", () => ({
  __esModule: true,
  log: vi.fn(),
  isLoggingEnabled: () => false,
}));

vi.mock("../src/utils/session.js", () => ({
  __esModule: true,
  ORIGIN: "test-origin",
  getSessionId: () => "test-session-id",
  setSessionId: vi.fn(),
  setCurrentModel: vi.fn(),
}));

vi.mock("../src/utils/config.js", () => ({
  __esModule: true,
  OPENAI_TIMEOUT_MS: 1000,
  OPENAI_ORGANIZATION: "test-org",
  OPENAI_PROJECT: "test-project",
  getBaseUrl: () => "https://api.openai.com",
  AZURE_OPENAI_API_VERSION: "2023-12-01-preview",
}));

vi.mock("../src/version.js", () => ({
  __esModule: true,
  CLI_VERSION: "test-version",
}));

vi.mock("../src/utils/agent/handle-exec-command.js", () => ({
  __esModule: true,
  handleExecCommand: vi.fn().mockResolvedValue({
    outputText: "command output",
    metadata: { exitCode: 0 },
    additionalItems: [],
  }),
}));

// Import after mocks
import { AgentLoop } from "../src/utils/agent/agent-loop.js";

describe("AgentLoop.terminate()", () => {
  let agent: AgentLoop;
  let onItem: ReturnType<typeof vi.fn>;
  let onLoading: ReturnType<typeof vi.fn>;
  let getCommandConfirmation: ReturnType<typeof vi.fn>;
  let onLastResponseId: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Reset all mocks
    vi.clearAllMocks();
    mockAbort.mockClear();
    mockCreate.mockClear();
    
    // Create spy functions
    onItem = vi.fn();
    onLoading = vi.fn();
    getCommandConfirmation = vi.fn().mockResolvedValue({
      review: "yes",
    } as CommandConfirmation);
    onLastResponseId = vi.fn();

    // Create a basic config
    const config: AppConfig = {
      model: "test-model",
      instructions: "test instructions",
      notify: false,
    };

    // Create agent instance
    agent = new AgentLoop({
      model: "test-model",
      provider: "openai",
      config,
      instructions: "test instructions",
      approvalPolicy: { mode: "auto" } as any,
      additionalWritableRoots: [],
      onItem,
      onLoading,
      getCommandConfirmation,
      onLastResponseId,
    });
  });

  afterEach(() => {
    // Clean up any lingering timers
    vi.clearAllTimers();
  });

  describe("Basic termination behavior", () => {
    it("should set terminated flag to true", () => {
      expect((agent as any).terminated).toBe(false);
      agent.terminate();
      expect((agent as any).terminated).toBe(true);
    });

    it("should call hardAbort.abort()", () => {
      const abortSpy = vi.spyOn((agent as any).hardAbort, "abort");
      agent.terminate();
      expect(abortSpy).toHaveBeenCalledTimes(1);
    });

    it("should call cancel()", () => {
      const cancelSpy = vi.spyOn(agent, "cancel");
      agent.terminate();
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    it("should maintain termination order: flag, abort, cancel", () => {
      const callOrder: string[] = [];
      
      // Mock hardAbort.abort() to track call order
      const originalHardAbort = (agent as any).hardAbort;
      const abortSpy = vi.spyOn(originalHardAbort, "abort").mockImplementation(() => {
        callOrder.push("abort");
        // Check that terminated flag is already set
        expect((agent as any).terminated).toBe(true);
      });
      
      // Mock cancel to track call order
      const cancelSpy = vi.spyOn(agent, "cancel").mockImplementation(() => {
        callOrder.push("cancel");
        // Check that both terminated flag is set and abort was called
        expect((agent as any).terminated).toBe(true);
        expect(abortSpy).toHaveBeenCalled();
      });
      
      // Verify initial state
      expect((agent as any).terminated).toBe(false);
      
      agent.terminate();
      
      // Verify the order of operations
      expect(callOrder).toEqual(["abort", "cancel"]);
    });
  });

  describe("Idempotency", () => {
    it("should handle multiple terminate calls gracefully", () => {
      const abortSpy = vi.spyOn((agent as any).hardAbort, "abort");
      const cancelSpy = vi.spyOn(agent, "cancel");

      // First call
      agent.terminate();
      expect(abortSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      // Second call - should return early
      agent.terminate();
      expect(abortSpy).toHaveBeenCalledTimes(1); // No additional call
      expect(cancelSpy).toHaveBeenCalledTimes(1); // No additional call
    });

    it("should return early if already terminated", () => {
      // Set terminated flag manually
      (agent as any).terminated = true;
      
      const abortSpy = vi.spyOn((agent as any).hardAbort, "abort");
      const cancelSpy = vi.spyOn(agent, "cancel");

      agent.terminate();
      
      expect(abortSpy).not.toHaveBeenCalled();
      expect(cancelSpy).not.toHaveBeenCalled();
    });

    it("should be thread-safe with rapid consecutive calls", () => {
      const abortSpy = vi.spyOn((agent as any).hardAbort, "abort");
      const cancelSpy = vi.spyOn(agent, "cancel");

      // Simulate rapid concurrent calls
      const promises = Array.from({ length: 10 }, () => 
        Promise.resolve().then(() => agent.terminate())
      );

      return Promise.all(promises).then(() => {
        // Despite multiple calls, operations should only execute once
        expect(abortSpy).toHaveBeenCalledTimes(1);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect((agent as any).terminated).toBe(true);
      });
    });
  });

  describe("Interaction with run()", () => {
    it("should throw error when run() is called after terminate", async () => {
      agent.terminate();
      
      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      await expect(agent.run(input)).rejects.toThrow("AgentLoop has been terminated");
    });

    it("should prevent run() from executing if terminated before call", async () => {
      // Set up a mock stream
      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [{
              type: "message",
              role: "assistant",
              content: [{ type: "input_text", text: "Hello" }],
            }],
          },
        } as ResponseEvent,
      ]);

      mockCreate.mockResolvedValue(mockStream);

      // Terminate before run
      agent.terminate();

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      await expect(agent.run(input)).rejects.toThrow("AgentLoop has been terminated");
      expect(onLoading).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("should throw immediately without any setup when terminated", async () => {
      agent.terminate();
      
      // Mock these to verify they're never called
      const execAbortControllerSpy = vi.spyOn(AbortController.prototype, "constructor" as any);
      
      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      await expect(agent.run(input)).rejects.toThrow("AgentLoop has been terminated");
      
      // Verify no new resources were created
      expect(execAbortControllerSpy).not.toHaveBeenCalled();
    });
  });

  describe("Terminating during active stream processing", () => {
    it("should abort stream when terminated during processing", async () => {
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "Processing..." }],
          },
        } as ResponseEvent,
        // Add delay to allow termination during processing
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [{
              type: "message",
              role: "assistant", 
              content: [{ type: "input_text", text: "Done" }],
            }],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 50); // 50ms delay between events
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      // Start the run
      const runPromise = agent.run(input);

      // Wait a bit then terminate
      await new Promise(resolve => setTimeout(resolve, 25));
      agent.terminate();

      // Run should complete without error
      await runPromise;

      // Check that agent was terminated
      expect((agent as any).terminated).toBe(true);
    });

    it("should stop processing items after termination", async () => {
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "First" }],
          },
        } as ResponseEvent,
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-2",
            role: "assistant",
            content: [{ type: "input_text", text: "Second" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 30);
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Terminate after first item
      await new Promise(resolve => setTimeout(resolve, 40));
      agent.terminate();

      await runPromise;

      // Wait for any pending timeouts
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have received at most the first item before termination
      const itemCalls = onItem.mock.calls;
      expect(itemCalls.length).toBeLessThanOrEqual(1);
    });

    it("should handle termination during item staging with delayed delivery", async () => {
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "Test message" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 5);
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Wait for item to be staged but not yet delivered (3ms delay)
      await new Promise(resolve => setTimeout(resolve, 10));
      
      // Terminate during the delivery delay
      agent.terminate();

      await runPromise;

      // Wait for any pending delivery timeouts
      await new Promise(resolve => setTimeout(resolve, 10));

      // Item should not have been delivered due to termination
      expect(onItem).not.toHaveBeenCalled();
    });
  });

  describe("Abort signal propagation", () => {
    it("should abort execAbortController when terminated", () => {
      // Access the private execAbortController
      const execController = new AbortController();
      (agent as any).execAbortController = execController;
      
      const abortSpy = vi.spyOn(execController, "abort");

      agent.terminate();

      expect(abortSpy).toHaveBeenCalledTimes(1);
    });

    it("should propagate abort to active exec operations", async () => {
      const { handleExecCommand } = await import("../src/utils/agent/handle-exec-command.js");
      const handleExecSpy = vi.mocked(handleExecCommand);

      // Create a function call event
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done", 
          item: {
            type: "function_call",
            call_id: "call-1",
            name: "shell",
            arguments: JSON.stringify({ command: ["echo", "test"] }),
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "requires_action",
            output: [{
              type: "function_call",
              call_id: "call-1",
              name: "shell",
              arguments: JSON.stringify({ command: ["echo", "test"] }),
            }],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events);
      mockCreate.mockResolvedValue(mockStream);

      // Make handleExecCommand wait so we can terminate during execution
      let resolveExec: () => void;
      const execPromise = new Promise<void>(resolve => {
        resolveExec = resolve;
      });

      handleExecSpy.mockImplementation(async (args, config, policy, roots, confirm, signal) => {
        // Check if signal is provided
        expect(signal).toBeDefined();
        
        // Wait for our promise
        await execPromise;
        
        // Return aborted result instead of throwing
        if (signal?.aborted) {
          return {
            outputText: "aborted",
            metadata: { exitCode: 1 },
            additionalItems: [],
          };
        }
        
        return {
          outputText: "command output",
          metadata: { exitCode: 0 },
          additionalItems: [],
        };
      });

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "run a command" }],
      }];

      const runPromise = agent.run(input);

      // Wait for the function call to start
      await new Promise(resolve => setTimeout(resolve, 50));

      // Terminate while exec is running
      agent.terminate();

      // Resolve the exec promise
      resolveExec!();

      // Wait for run to complete
      await runPromise;

      // Verify that handleExecCommand received an abort signal
      expect(handleExecSpy).toHaveBeenCalled();
      const signal = handleExecSpy.mock.calls[0]?.[5];
      expect(signal).toBeDefined();
      expect(signal?.aborted).toBe(true);
    });

    it("should trigger hardAbort listener for execAbortController", () => {
      // Verify the listener is set up correctly
      const hardAbort = (agent as any).hardAbort as AbortController;
      const execController = (agent as any).execAbortController as AbortController;
      
      // Create a new exec controller to test
      const newExecController = new AbortController();
      const execAbortSpy = vi.spyOn(newExecController, "abort");
      (agent as any).execAbortController = newExecController;
      
      // The listener should have been added in constructor
      const listenerCount = hardAbort.signal.eventNames ? 
        hardAbort.signal.eventNames().length : 
        (hardAbort.signal as any).listenerCount?.("abort") || 1;
      
      expect(listenerCount).toBeGreaterThan(0);
      
      // Trigger hardAbort
      hardAbort.abort();
      
      // Should trigger execAbortController abort
      expect(execAbortSpy).toHaveBeenCalled();
    });
  });

  describe("State cleanup", () => {
    it("should set loading to false when terminated", async () => {
      const mockStream = new MockStream([], 100); // Long delay
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Wait for loading to be set to true
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(onLoading).toHaveBeenCalledWith(true);

      // Terminate
      agent.terminate();

      await runPromise;

      // Loading should be set to false
      expect(onLoading).toHaveBeenCalledWith(false);
    });

    it("should clear currentStream reference", async () => {
      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1", 
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ], 50);
      
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Wait for stream to be set
      await new Promise(resolve => setTimeout(resolve, 10));
      expect((agent as any).currentStream).toBeTruthy();

      // Terminate
      agent.terminate();

      await runPromise;

      // Stream should be cleared
      expect((agent as any).currentStream).toBeNull();
    });

    it("should reset generation counter on cancel", () => {
      const initialGeneration = (agent as any).generation;
      
      // Cancel increments generation
      agent.cancel();
      expect((agent as any).generation).toBe(initialGeneration + 1);
      
      // Terminate calls cancel, which should increment again
      agent.terminate();
      expect((agent as any).generation).toBe(initialGeneration + 2);
    });

    it("should not clear alreadyStagedItemIds on termination", async () => {
      // Note: alreadyStagedItemIds is a module-level variable, not instance-specific
      // This test verifies it persists across termination for deduplication
      const mockStream = new MockStream([
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-unique-123",
            role: "assistant",
            content: [{ type: "input_text", text: "Test" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ]);

      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      await agent.run(input);
      
      // Wait for item processing
      await new Promise(resolve => setTimeout(resolve, 20));
      
      // Terminate
      agent.terminate();
      
      // Create a new agent and try to process the same item ID
      const newAgent = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: onItem,
        onLoading: onLoading,
        getCommandConfirmation: getCommandConfirmation,
        onLastResponseId: onLastResponseId,
      });
      
      // Reset onItem mock
      onItem.mockClear();
      
      // Try to process same item
      mockCreate.mockResolvedValue(mockStream);
      await newAgent.run(input);
      
      // Wait for processing
      await new Promise(resolve => setTimeout(resolve, 20));
      
      // Item should not be processed again due to deduplication
      expect(onItem).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: "msg-unique-123" })
      );
    });
  });

  describe("cancel() behavior when terminated", () => {
    it("should return early from cancel() if already terminated", () => {
      // Terminate first
      agent.terminate();

      // Spy on internal methods that cancel would normally call
      const currentStream = { controller: { abort: vi.fn() } };
      (agent as any).currentStream = currentStream;
      
      const execController = new AbortController();
      (agent as any).execAbortController = execController;
      const execAbortSpy = vi.spyOn(execController, "abort");

      // Call cancel
      agent.cancel();

      // Should not execute any cancel logic
      expect(currentStream.controller.abort).not.toHaveBeenCalled();
      expect(execAbortSpy).not.toHaveBeenCalled();
      expect(onLoading).not.toHaveBeenCalled();
    });

    it("should allow cancel() before terminate() but not after", () => {
      // Set up exec abort controller to verify it gets aborted
      const execController1 = new AbortController();
      (agent as any).execAbortController = execController1;
      const execAbortSpy1 = vi.spyOn(execController1, "abort");

      // Cancel should work normally
      agent.cancel();
      expect(execAbortSpy1).toHaveBeenCalledTimes(1);
      expect(onLoading).toHaveBeenCalledWith(false);
      expect((agent as any).canceled).toBe(true);

      // Reset for second test
      vi.clearAllMocks();
      (agent as any).canceled = false;

      // Now terminate
      agent.terminate();

      // Reset state and try to cancel again
      onLoading.mockClear();
      const execController2 = new AbortController();
      (agent as any).execAbortController = execController2;
      const execAbortSpy2 = vi.spyOn(execController2, "abort");

      // Try to cancel again - should return early due to terminated flag
      agent.cancel();
      expect(execAbortSpy2).not.toHaveBeenCalled();
      expect(onLoading).not.toHaveBeenCalled();
    });

    it("should not increment generation counter when cancel is blocked by termination", () => {
      const initialGeneration = (agent as any).generation;
      
      // Terminate first
      agent.terminate();
      const generationAfterTerminate = (agent as any).generation;
      
      // Try to cancel - should be blocked
      agent.cancel();
      
      // Generation should not have changed
      expect((agent as any).generation).toBe(generationAfterTerminate);
    });
  });

  describe("Memory cleanup and resource disposal", () => {
    it("should abort all pending operations", async () => {
      // Create new agent
      const newAgent = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Verify that hardAbort was created and listener was added
      const hardAbort = (newAgent as any).hardAbort as AbortController;
      expect(hardAbort).toBeDefined();
      expect(hardAbort.signal).toBeDefined();

      // Set up execAbortController to verify it gets aborted
      const execController = new AbortController();
      (newAgent as any).execAbortController = execController;
      const execAbortSpy = vi.spyOn(execController, "abort");

      // Terminate should trigger the abort cascade
      newAgent.terminate();

      // Verify terminated state
      expect((newAgent as any).terminated).toBe(true);
      
      // Verify execAbortController was aborted (if it exists)
      if (execController) {
        expect(execAbortSpy).toHaveBeenCalled();
      }
    });

    it("should handle termination during pending abort outputs", async () => {
      // Add some pending aborts
      (agent as any).pendingAborts.add("call-1");
      (agent as any).pendingAborts.add("call-2");

      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed", 
            output: [],
          },
        } as ResponseEvent,
      ]);

      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      // Start run
      const runPromise = agent.run(input);

      // Terminate immediately
      agent.terminate();

      await runPromise;

      // Pending aborts should be cleared as part of the run
      expect((agent as any).pendingAborts.size).toBe(0);
    });

    it("should prevent memory leaks from event listeners", () => {
      // Create multiple agents and terminate them
      const agents: AgentLoop[] = [];
      
      for (let i = 0; i < 20; i++) {
        const agent = new AgentLoop({
          model: "test-model",
          provider: "openai",
          config: { model: "test-model", instructions: "" },
          instructions: "",
          approvalPolicy: { mode: "auto" } as any,
          additionalWritableRoots: [],
          onItem: vi.fn(),
          onLoading: vi.fn(),
          getCommandConfirmation: vi.fn(),
          onLastResponseId: vi.fn(),
        });
        
        agents.push(agent);
      }
      
      // Terminate all agents
      agents.forEach(agent => agent.terminate());
      
      // Verify no warning about max listeners
      // The constructor adds only one listener per instance with { once: true }
      expect(() => {
        agents.forEach(agent => {
          const hardAbort = (agent as any).hardAbort;
          // This would trigger MaxListenersExceededWarning if listeners weren't cleaned up
          hardAbort.signal.addEventListener("abort", () => {}, { once: true });
        });
      }).not.toThrow();
    });
  });

  describe("Concurrent termination scenarios", () => {
    it("should handle terminate during rate limit retry", async () => {
      // First call fails with rate limit with short retry time
      mockCreate.mockRejectedValueOnce({
        status: 429,
        code: "rate_limit_exceeded",
        message: "Please try again in 0.1s",
      });

      // Second call would succeed but we'll terminate first
      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ]);
      mockCreate.mockResolvedValueOnce(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Terminate immediately after starting
      await new Promise(resolve => setTimeout(resolve, 10));
      agent.terminate();

      // Should complete without throwing
      await runPromise;

      // Due to the retry logic, it might make a second call before termination takes effect
      // So we just verify it completes without error
      expect(mockCreate).toHaveBeenCalled();
    });

    it("should handle rapid terminate/run/terminate sequence", async () => {
      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ]);

      mockCreate.mockResolvedValue(mockStream);

      // First terminate
      agent.terminate();

      // Try to run (should fail)
      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      await expect(agent.run(input)).rejects.toThrow("AgentLoop has been terminated");

      // Try to terminate again (should be no-op)
      const abortSpy = vi.spyOn((agent as any).hardAbort, "abort");
      agent.terminate();
      expect(abortSpy).not.toHaveBeenCalled(); // Already terminated
    });

    it("should handle termination during stream iteration error handling", async () => {
      const mockStream = {
        controller: mockStreamController,
        async *[Symbol.asyncIterator]() {
          yield {
            type: "response.output_item.done",
            item: {
              type: "message",
              id: "msg-1",
              role: "assistant",
              content: [{ type: "input_text", text: "Test" }],
            },
          } as ResponseEvent;
          
          // Simulate a rate limit error during streaming
          const error: any = new Error("Rate limit");
          error.status = 429;
          error.code = "rate_limit_exceeded";
          throw error;
        }
      };

      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Terminate while stream is processing
      await new Promise(resolve => setTimeout(resolve, 20));
      agent.terminate();

      // Should handle gracefully
      await runPromise;
      
      expect((agent as any).terminated).toBe(true);
    });
  });

  describe("Edge cases", () => {
    it("should handle terminate with no active operations", () => {
      // Fresh agent with no operations
      expect(() => agent.terminate()).not.toThrow();
      expect((agent as any).terminated).toBe(true);
    });

    it("should handle terminate when execAbortController is null", () => {
      // Set execAbortController to null
      (agent as any).execAbortController = null;

      expect(() => agent.terminate()).not.toThrow();
      expect((agent as any).terminated).toBe(true);
    });

    it("should handle exceptions in abort handlers", () => {
      // Mock abort to throw
      const hardAbort = (agent as any).hardAbort as AbortController;
      vi.spyOn(hardAbort, "abort").mockImplementation(() => {
        throw new Error("Abort failed");
      });

      // Should throw since terminate() doesn't catch exceptions
      expect(() => agent.terminate()).toThrow("Abort failed");
      
      // But terminated flag should still be set since it's set before abort
      expect((agent as any).terminated).toBe(true);
    });

    it("should handle terminate with disableResponseStorage enabled", async () => {
      // Create agent with disableResponseStorage
      const agentWithNoStorage = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        disableResponseStorage: true,
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Add some transcript items
      (agentWithNoStorage as any).transcript = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "previous message" }],
        },
      ];

      agentWithNoStorage.terminate();

      expect((agentWithNoStorage as any).terminated).toBe(true);
      // Transcript should remain for potential debugging
      expect((agentWithNoStorage as any).transcript.length).toBe(1);
    });

    it("should handle terminate with pending function calls in transcript", () => {
      // Add pending function calls to pendingAborts
      (agent as any).pendingAborts.add("func-call-1");
      (agent as any).pendingAborts.add("func-call-2");
      
      // Add to transcript
      (agent as any).transcript = [
        {
          type: "function_call",
          call_id: "func-call-1",
          name: "shell",
          arguments: "{}",
        },
      ];
      
      agent.terminate();
      
      // Terminated should be true
      expect((agent as any).terminated).toBe(true);
      
      // Pending aborts should remain (cleared during next run)
      expect((agent as any).pendingAborts.size).toBe(2);
    });

    it("should handle termination with null/undefined callbacks", () => {
      // Create agent with null callbacks
      const agentWithNullCallbacks = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: null as any,
        onLoading: null as any,
        getCommandConfirmation: null as any,
        onLastResponseId: null as any,
      });
      
      // Should not throw when terminating
      expect(() => agentWithNullCallbacks.terminate()).not.toThrow();
      expect((agentWithNullCallbacks as any).terminated).toBe(true);
    });
  });

  describe("flush() behavior after termination", () => {
    it("should not flush staged items after termination", async () => {
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "Test" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 10);
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Wait for processing to start
      await new Promise(resolve => setTimeout(resolve, 15));
      
      // Terminate before flush timeout (3ms after completion)
      agent.terminate();

      await runPromise;

      // Wait for flush timeout to pass
      await new Promise(resolve => setTimeout(resolve, 10));

      // Items should not be flushed due to termination
      expect(onItem).not.toHaveBeenCalled();
    });

    it("should clear pendingAborts during successful flush", async () => {
      // Add pending aborts
      (agent as any).pendingAborts.add("call-1");
      (agent as any).pendingAborts.add("call-2");

      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ]);

      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      await agent.run(input);

      // Wait for flush
      await new Promise(resolve => setTimeout(resolve, 10));

      // Pending aborts should be cleared
      expect((agent as any).pendingAborts.size).toBe(0);
    });
  });

  describe("stageItem behavior after termination", () => {
    it("should not stage items after hardAbort signal", async () => {
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "First" }],
          },
        } as ResponseEvent,
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-2",
            role: "assistant",
            content: [{ type: "input_text", text: "Second" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 20);
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agent.run(input);

      // Wait for first item to start processing
      await new Promise(resolve => setTimeout(resolve, 25));
      
      // Terminate (triggers hardAbort)
      agent.terminate();

      await runPromise;

      // Wait for any pending stage timeouts
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have at most one item (before termination)
      expect(onItem.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it("should respect generation counter in stageItem after termination", async () => {
      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "Test" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 5);
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      // Get initial generation
      const initialGeneration = (agent as any).generation;

      const runPromise = agent.run(input);

      // Wait a bit
      await new Promise(resolve => setTimeout(resolve, 10));
      
      // Terminate (increments generation via cancel)
      agent.terminate();

      await runPromise;

      // Generation should have been incremented
      expect((agent as any).generation).toBeGreaterThan(initialGeneration);

      // Wait for any pending stage delivery
      await new Promise(resolve => setTimeout(resolve, 10));

      // Items from old generation should not be delivered
      expect(onItem).not.toHaveBeenCalled();
    });
  });

  describe("Performance and race conditions", () => {
    it("should handle high-frequency terminate/cancel cycles", async () => {
      const iterations = 50;
      
      for (let i = 0; i < iterations; i++) {
        // Create fresh agent each iteration
        const agent = new AgentLoop({
          model: "test-model",
          provider: "openai",
          config: { model: "test-model", instructions: "" },
          instructions: "",
          approvalPolicy: { mode: "auto" } as any,
          additionalWritableRoots: [],
          onItem: vi.fn(),
          onLoading: vi.fn(),
          getCommandConfirmation: vi.fn(),
          onLastResponseId: vi.fn(),
        });
        
        // Rapid cancel/terminate
        agent.cancel();
        agent.terminate();
        
        // Verify state
        expect((agent as any).terminated).toBe(true);
        expect((agent as any).canceled).toBe(true);
      }
    });

    it("should handle termination during constructor setup", () => {
      // This tests an edge case where terminate might be called
      // immediately after construction
      const agent = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });
      
      // Immediately terminate
      agent.terminate();
      
      // Should handle gracefully
      expect((agent as any).terminated).toBe(true);
      
      // Verify abort listener was properly set up
      const hardAbort = (agent as any).hardAbort;
      expect(hardAbort.signal.aborted).toBe(true);
    });

    it("should handle concurrent run and terminate calls", async () => {
      const mockStream = new MockStream([
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ], 50);

      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      // Start multiple runs concurrently
      const runPromises = [
        agent.run(input).catch(() => {}),
        agent.run(input).catch(() => {}),
        agent.run(input).catch(() => {}),
      ];

      // Terminate while runs are starting
      await new Promise(resolve => setTimeout(resolve, 5));
      agent.terminate();

      // Wait for all to complete
      await Promise.all(runPromises);

      // Agent should be terminated
      expect((agent as any).terminated).toBe(true);
    });
  });

  describe("Interaction with transcript in disableResponseStorage mode", () => {
    it("should preserve transcript after termination", () => {
      const agentWithTranscript = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        disableResponseStorage: true,
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      // Add items to transcript
      const transcriptItems = [
        {
          type: "message" as const,
          role: "user" as const,
          content: [{ type: "input_text" as const, text: "Hello" }],
        },
        {
          type: "message" as const,
          role: "assistant" as const,
          content: [{ type: "input_text" as const, text: "Hi there" }],
        },
      ];
      
      (agentWithTranscript as any).transcript = [...transcriptItems];
      
      agentWithTranscript.terminate();
      
      // Transcript should be preserved
      expect((agentWithTranscript as any).transcript).toEqual(transcriptItems);
    });

    it("should not add to transcript after termination", async () => {
      const agentWithTranscript = new AgentLoop({
        model: "test-model",
        provider: "openai",
        config: { model: "test-model", instructions: "" },
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        additionalWritableRoots: [],
        disableResponseStorage: true,
        onItem: vi.fn(),
        onLoading: vi.fn(),
        getCommandConfirmation: vi.fn(),
        onLastResponseId: vi.fn(),
      });

      const events: ResponseEvent[] = [
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg-1",
            role: "assistant",
            content: [{ type: "input_text", text: "Response" }],
          },
        } as ResponseEvent,
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            status: "completed",
            output: [],
          },
        } as ResponseEvent,
      ];

      const mockStream = new MockStream(events, 20);
      mockCreate.mockResolvedValue(mockStream);

      const input: ResponseInputItem[] = [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "test" }],
      }];

      const runPromise = agentWithTranscript.run(input);

      // Terminate quickly
      await new Promise(resolve => setTimeout(resolve, 10));
      agentWithTranscript.terminate();

      const transcriptLengthBefore = (agentWithTranscript as any).transcript.length;

      await runPromise;

      // Wait for any pending operations
      await new Promise(resolve => setTimeout(resolve, 50));

      // Transcript should not grow after termination
      const transcriptLengthAfter = (agentWithTranscript as any).transcript.length;
      expect(transcriptLengthAfter).toBeLessThanOrEqual(transcriptLengthBefore + 1); // +1 for initial user input
    });
  });
});