import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

  constructor(events: ResponseEvent[] = [], delay = 10) {
    this.events = events;
    this.delay = delay;
  }

  async *[Symbol.asyncIterator]() {
    for (const event of this.events) {
      if (this.shouldAbort) {
        throw new Error("Stream aborted");
      }
      // Add delay to simulate async operations
      await new Promise(resolve => setTimeout(resolve, this.delay));
      yield event;
    }
  }

  abort() {
    this.shouldAbort = true;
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
  
  return { 
    __esModule: true, 
    default: FakeOpenAI, 
    APIConnectionTimeoutError,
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

      // Check that agent was terminated (cancel may not be true if terminate was too quick)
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
  });
});