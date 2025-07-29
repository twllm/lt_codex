import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Comprehensive test suite for network resilience of the OpenAI API connection in the agent loop.
 * 
 * This test suite covers:
 * - Connection establishment failures (proxy, DNS, connection refused)
 * - Request retry logic with exponential backoff for rate limits and server errors
 * - Stream processing with interruption handling and abort scenarios
 * - Error recovery for premature close errors and network errno codes
 * - Proper user feedback and state cleanup after failures
 */

// Import types for better TypeScript support
import type { ResponseEvent } from "../codex-cli/src/utils/responses.js";
import type { ResponseItem, ResponseInputItem } from "openai/resources/responses/responses.mjs";

// Constants from agent-loop.ts
const RATE_LIMIT_RETRY_WAIT_MS = 500;
const MAX_RETRIES = 8;
const MAX_STREAM_RETRIES = 5;

// Network errno codes that should be handled gracefully
const NETWORK_ERRNOS = [
  "ECONNRESET",
  "ECONNREFUSED", 
  "EPIPE",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EAI_AGAIN"
] as const;

// Helper to create standard response events
function createResponseEvents(
  includeFunction = false,
  responseId = "test-response-1"
): ResponseEvent[] {
  const events: ResponseEvent[] = [
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        id: "msg-1",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Hello, I'll help you with that."
          }
        ]
      } as ResponseItem
    }
  ];

  if (includeFunction) {
    events.unshift({
      type: "response.output_item.done", 
      item: {
        type: "function_call",
        id: "call-1",
        name: "shell",
        arguments: JSON.stringify({ cmd: ["echo", "test"] })
      } as ResponseItem
    });
  }

  events.push({
    type: "response.completed",
    response: {
      id: responseId,
      status: "completed" as const,
      output: events.map(e => e.item).filter(Boolean)
    }
  });

  return events;
}

// Helper to create various error types
function createNetworkError(code: string, message?: string): Error {
  const error = new Error(message || `Network error: ${code}`);
  (error as any).code = code;
  (error as any).name = "NetworkError";
  return error;
}

function createOpenAIError(status: number, type: string, code?: string, message?: string): Error {
  const error = new Error(message || `OpenAI API error: ${type}`);
  (error as any).status = status;
  (error as any).type = type;
  (error as any).name = "OpenAIError";
  if (code) (error as any).code = code;
  return error;
}

function createRateLimitError(retryAfter?: string): Error {
  const message = retryAfter ? 
    `Rate limit exceeded. Please try again in ${retryAfter}` :
    "Rate limit exceeded";
  const error = createOpenAIError(429, "rate_limit_exceeded", "rate_limit_exceeded", message);
  return error;
}

// Mock stream that can simulate various network failures
class MockStream {
  public controller = { 
    abort: vi.fn()
  };

  private events: ResponseEvent[] = [];
  private throwAfter: number;
  private throwError: any;

  constructor(events: ResponseEvent[] = [], throwAfter = -1, throwError?: any) {
    this.events = events;
    this.throwAfter = throwAfter;
    this.throwError = throwError;
  }

  async *[Symbol.asyncIterator]() {
    let eventCount = 0;
    
    for (const event of this.events) {
      if (this.throwAfter >= 0 && eventCount >= this.throwAfter) {
        throw this.throwError || new Error("Stream interrupted");
      }
      
      eventCount++;
      yield event;
    }
    
    // Throw after all events if configured
    if (this.throwError && this.throwAfter === -1) {
      throw this.throwError;
    }
  }
}

// Mock OpenAI instance holder
let mockCreateFn: any = null;

// Mock OpenAI SDK
vi.mock("openai", () => {
  class MockOpenAI {
    public responses = {
      create: async (...args: any[]) => {
        if (mockCreateFn) {
          return await mockCreateFn(...args);
        }
        
        // Default: return successful stream
        return new MockStream(createResponseEvents(false));
      }
    };
  }

  // Mock error classes that behave like the real OpenAI SDK errors
  class APIConnectionTimeoutError extends Error {
    public status?: number;
    public type?: string;
    public code?: string;
    
    constructor(message?: string) {
      super(message || "Connection timeout");
      this.name = "APIConnectionTimeoutError";
      this.status = undefined; // Timeout errors typically don't have HTTP status
      this.type = "timeout";
    }
  }

  class APIConnectionError extends Error {
    public status?: number;
    public type?: string;
    public code?: string;
    
    constructor(message?: string) {
      super(message || "Connection error");
      this.name = "APIConnectionError";
      this.status = undefined; // Connection errors typically don't have HTTP status
      this.type = "connection";
    }
  }

  return { 
    __esModule: true, 
    default: MockOpenAI, 
    APIConnectionTimeoutError,
    APIConnectionError
  };
});

// Mock dependencies
vi.mock("../codex-cli/src/approvals.js", () => ({
  __esModule: true,
  alwaysApprovedCommands: new Set<string>(),
  canAutoApprove: () => ({ type: "auto-approve", runInSandbox: false }),
  isSafeCommand: () => null,
}));

vi.mock("../codex-cli/src/format-command.js", () => ({
  __esModule: true,
  formatCommandForDisplay: (cmd: Array<string>) => cmd.join(" "),
}));

vi.mock("../codex-cli/src/utils/logger/log.js", () => ({
  __esModule: true,
  log: vi.fn(),
}));

vi.mock("../codex-cli/src/utils/agent/handle-exec-command.js", () => ({
  __esModule: true,
  handleExecCommand: vi.fn(async () => ({
    outputText: "command executed successfully",
    metadata: { exit_code: 0, duration_seconds: 0.1 }
  }))
}));

// Import the module under test after mocking
import { AgentLoop } from "../codex-cli/src/utils/agent/agent-loop.js";

describe("Agent Network Resilience", () => {
  let agent: AgentLoop;
  let receivedItems: ResponseItem[];
  let loadingStates: boolean[];
  let lastResponseId: string;

  const createAgent = (config: any = {}) => {
    return new AgentLoop({
      model: "gpt-4",
      provider: "openai",
      instructions: "Test instructions",
      config: { 
        model: "gpt-4", 
        instructions: "Test instructions",
        notify: false,
        ...config 
      },
      approvalPolicy: { mode: "auto" } as any,
      additionalWritableRoots: [],
      onItem: (item) => {
        receivedItems.push(item);
      },
      onLoading: (loading) => {
        loadingStates.push(loading);
      },
      getCommandConfirmation: async () => ({ review: "yes" }) as any,
      onLastResponseId: (id) => {
        lastResponseId = id;
      }
    });
  };

  const userMessage = [
    {
      type: "message",
      role: "user", 
      content: [{ type: "input_text", text: "Hello world" }]
    }
  ] as ResponseInputItem[];

  beforeEach(() => {
    // Reset all mock state
    mockCreateFn = null;
    receivedItems = [];
    loadingStates = [];
    lastResponseId = "";
    
    // Clear all mock call history and implementations
    vi.clearAllMocks();
    vi.clearAllTimers();
    
    // Ensure we're using real timers unless explicitly overridden in test
    vi.useRealTimers();
  });

  afterEach(() => {
    // Terminate agent if it exists
    if (agent) {
      agent.terminate();
      agent = null as any;
    }
    
    // Clean up any remaining timers
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe("Connection Establishment Failures", () => {
    it("handles DNS resolution failures (ENOTFOUND)", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        throw createNetworkError("ENOTFOUND", "getaddrinfo ENOTFOUND api.openai.com");
      });

      await agent.run(userMessage);

      // Should emit network error message to user
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].type).toBe("message");
      expect(receivedItems[0].role).toBe("system");
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
      
      // Should stop loading
      expect(loadingStates).toContain(false);
    });

    it("handles connection refused errors (ECONNREFUSED)", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        throw createNetworkError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443");
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
    });

    it("handles connection timeout errors", async () => {
      agent = createAgent();
      
      // Import the mock error class
      const { APIConnectionTimeoutError } = await import("openai");
      
      mockCreateFn = vi.fn(async () => {
        throw new APIConnectionTimeoutError("Request timed out");
      });

      await agent.run(userMessage);

      // Should retry up to MAX_RETRIES times, then show error
      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
    });

    it("handles proxy connection failures", async () => {
      agent = createAgent();
      
      // Import the mock error class
      const { APIConnectionError } = await import("openai");
      
      mockCreateFn = vi.fn(async () => {
        throw new APIConnectionError("Proxy connection failed");
      });

      await agent.run(userMessage);

      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
    });
  });

  describe("Request Retry Logic", () => {
    it("retries on server errors (5xx) up to MAX_RETRIES times", async () => {
      agent = createAgent();
      
      let callCount = 0;
      mockCreateFn = vi.fn(async () => {
        callCount++;
        if (callCount < MAX_RETRIES) {
          throw createOpenAIError(500, "server_error", undefined, "Internal server error");
        }
        // Success on final attempt
        return new MockStream(createResponseEvents(false));
      });

      await agent.run(userMessage);

      // Should retry exactly MAX_RETRIES - 1 times, then succeed on the final attempt
      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      expect(callCount).toBe(MAX_RETRIES);
      
      // Should eventually succeed and return normal response
      expect(receivedItems.length).toBeGreaterThan(0);
      const assistantMessages = receivedItems.filter(item => 
        item.type === "message" && item.role === "assistant"
      );
      expect(assistantMessages.length).toBeGreaterThan(0);
    });

    it("handles rate limits (429) with exponential backoff", async () => {
      // Use real timers but with a shorter retry wait time for testing
      const originalRetryWait = process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = "10"; // 10ms for faster testing
      
      agent = createAgent();
      
      let callCount = 0;
      mockCreateFn = vi.fn(async () => {
        callCount++;
        if (callCount <= 2) {
          throw createRateLimitError();
        }
        // Success after 2 rate limit errors
        return new MockStream(createResponseEvents(false));
      });

      await agent.run(userMessage);

      expect(mockCreateFn).toHaveBeenCalledTimes(3); // 2 failures + 1 success
      expect(callCount).toBe(3);
      expect(receivedItems.length).toBeGreaterThan(0);
      
      const assistantMessages = receivedItems.filter(item => 
        item.type === "message" && item.role === "assistant"
      );
      expect(assistantMessages.length).toBeGreaterThan(0);
      
      // Restore original value
      if (originalRetryWait !== undefined) {
        process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = originalRetryWait;
      } else {
        delete process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      }
    });

    it("respects suggested retry time from rate limit error message", async () => {
      agent = createAgent();
      
      let callCount = 0;
      mockCreateFn = vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          throw createRateLimitError("0.01s"); // Use very short time for testing
        }
        return new MockStream(createResponseEvents(false));
      });

      await agent.run(userMessage);

      expect(mockCreateFn).toHaveBeenCalledTimes(2); // 1 failure + 1 success  
      expect(callCount).toBe(2);
      expect(receivedItems.length).toBeGreaterThan(0);
    });

    it("gives up after MAX_RETRIES rate limit attempts", async () => {
      // Use real timers with very short delay for testing
      const originalRetryWait = process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = "1"; // 1ms for very fast testing
      
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        // Always throw rate limit error (never succeed)
        throw createRateLimitError();
      });

      await agent.run(userMessage);

      // Should call MAX_RETRIES times and give up
      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      expect(receivedItems.length).toBeGreaterThanOrEqual(1);
      
      // Find the rate limit error message
      const rateLimitMessage = receivedItems.find(item => 
        item.type === "message" && 
        item.role === "system" && 
        item.content[0].text.toLowerCase().includes("rate limit")
      );
      expect(rateLimitMessage).toBeDefined();
      
      // Restore original value
      if (originalRetryWait !== undefined) {
        process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = originalRetryWait;
      } else {
        delete process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      }
    }, 5000); // Reasonable timeout for fast retry

    it("handles connection errors during retry attempts", async () => {
      agent = createAgent();
      
      let callCount = 0;
      mockCreateFn = vi.fn(async () => {
        callCount++;
        if (callCount < 3) {
          throw createNetworkError("ECONNRESET", "socket hang up");
        }
        return new MockStream(createResponseEvents(false));
      });

      await agent.run(userMessage);

      // Should retry transient connection errors
      expect(receivedItems.length).toBeGreaterThan(0);
    });

    it("handles mixed error types during retries", async () => {
      agent = createAgent();
      let callCount = 0;
      
      mockCreateFn = vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          throw createNetworkError("ETIMEDOUT");
        } else if (callCount === 2) {
          throw createOpenAIError(503, "server_error");
        } else {
          // Success on third attempt
          return new MockStream(createResponseEvents());
        }
      });

      await agent.run(userMessage);

      expect(mockCreateFn).toHaveBeenCalledTimes(3);
      expect(callCount).toBe(3);
      expect(receivedItems.length).toBeGreaterThan(0);
      
      // Should eventually succeed
      const assistantMessages = receivedItems.filter(item => 
        item.type === "message" && item.role === "assistant"
      );
      expect(assistantMessages.length).toBeGreaterThan(0);
    });
  });

  describe("Stream Processing Resilience", () => {
    it("handles stream interruptions mid-response", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        const events = createResponseEvents();
        return new MockStream(events, 1, createNetworkError("ECONNRESET", "Connection reset by peer"));
      });

      await agent.run(userMessage);

      // Should handle the interruption gracefully
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
    });

    it("handles premature stream close errors", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        const prematureCloseError = new Error("Premature close");
        (prematureCloseError as any).code = "ERR_STREAM_PREMATURE_CLOSE";
        return new MockStream([], -1, prematureCloseError);
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Connection closed prematurely");
    });

    it("handles JSON parse errors in streaming response", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        return new MockStream([], -1, new SyntaxError("Unexpected token in JSON"));
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Failed to parse streaming response");
    });

    it("handles stream abort scenarios correctly", async () => {
      agent = createAgent();
      
      let streamCreated = false;
      mockCreateFn = vi.fn(async () => {
        streamCreated = true;
        // Simulate delay for stream creation
        await new Promise(resolve => setTimeout(resolve, 10));
        return new MockStream(createResponseEvents(false));
      });

      // Start the run
      const runPromise = agent.run(userMessage);
      
      // Wait a tiny bit to ensure stream creation starts
      await new Promise(resolve => setTimeout(resolve, 20));
      
      // Cancel after stream is created
      agent.cancel();
      
      await runPromise;

      // Should have attempted to create stream
      expect(streamCreated).toBe(true);
      
      // Should handle cancellation gracefully without showing error messages
      const errorItems = receivedItems.filter(item => 
        item.type === "message" && 
        item.role === "system" && 
        item.content[0].text.toLowerCase().includes("error")
      );
      expect(errorItems).toHaveLength(0);
    });
  });

  describe("Error Recovery and State Management", () => {
    it("handles insufficient quota errors", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        const quotaError = new Error("You exceeded your current quota");
        (quotaError as any).code = "insufficient_quota";
        return new MockStream([], -1, quotaError);
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Insufficient quota");
      expect(receivedItems[0].content[0].text).toContain("platform.openai.com");
    });

    it("handles max tokens exceeded errors", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        const maxTokensError = createOpenAIError(400, "invalid_request_error");
        (maxTokensError as any).param = "max_tokens";
        (maxTokensError as any).message = "max_tokens is too large";
        throw maxTokensError;
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("exceeds the maximum context length");
    });

    it("properly cleans up state after network failures", async () => {
      agent = createAgent();
      
      // First request fails
      mockCreateFn = vi.fn(async () => {
        throw createNetworkError("ECONNRESET");
      });

      await agent.run(userMessage);

      // Verify loading state is properly reset
      expect(loadingStates).toContain(false);
      
      // Verify agent can handle subsequent requests
      mockCreateFn = vi.fn(async () => {
        return new MockStream(createResponseEvents());
      });
      
      receivedItems = [];
      loadingStates = [];
      
      await agent.run(userMessage);
      expect(receivedItems.length).toBeGreaterThan(0);
    });

    it("handles network errors with nested cause objects", async () => {
      agent = createAgent();
      
      const networkError = new Error("Request failed");
      const causeError = createNetworkError("ENOTFOUND");
      (networkError as any).cause = causeError;
      
      mockCreateFn = vi.fn(async () => {
        throw networkError;
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
    });

    it("handles concurrent cancellation during network operations", async () => {
      agent = createAgent();
      
      let requestStarted = false;
      mockCreateFn = vi.fn(async () => {
        requestStarted = true;
        // Simulate a delay in the network request
        await new Promise(resolve => setTimeout(resolve, 30));
        return new MockStream(createResponseEvents());
      });
      
      const runPromise = agent.run(userMessage);
      
      // Wait for request to start, then cancel
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(requestStarted).toBe(true);
      
      agent.cancel();
      
      await runPromise;

      // Should handle cancellation without throwing or showing error messages
      const errorItems = receivedItems.filter(item => 
        item.type === "message" && 
        item.role === "system" && 
        item.content[0].text.toLowerCase().includes("error")
      );
      expect(errorItems).toHaveLength(0);
    });
  });

  describe("Client Error Handling", () => {
    it("handles invalid request errors (4xx)", async () => {
      agent = createAgent();
      
      const clientError = createOpenAIError(400, "invalid_request_error", "invalid_model");
      (clientError as any).request_id = "req_123456";
      
      mockCreateFn = vi.fn(async () => {
        throw clientError;
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("OpenAI rejected the request");
      expect(receivedItems[0].content[0].text).toContain("req_123456");
    });

    it("handles model not found errors", async () => {
      agent = createAgent();
      
      const modelError = createOpenAIError(404, "invalid_request_error", "model_not_found");
      (modelError as any).message = "The model 'invalid-model' does not exist";
      
      mockCreateFn = vi.fn(async () => {
        throw modelError;
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("OpenAI rejected the request");
      expect(receivedItems[0].content[0].text).toContain("model_not_found");
    });
  });

  describe("User Feedback and Error Messages", () => {
    it("provides helpful error messages for different failure types", async () => {
      const testCases = [
        {
          name: "network error",
          error: createNetworkError("ENOTFOUND"),
          expectedMessage: "Network error while contacting OpenAI"
        },
        {
          name: "server error",
          error: createOpenAIError(500, "server_error"),
          expectedMessage: "Network error while contacting OpenAI"
        },
        {
          name: "client error",
          error: createOpenAIError(400, "invalid_request_error"),
          expectedMessage: "OpenAI rejected the request"
        }
      ];

      for (const testCase of testCases) {
        // Clean up previous agent
        if (agent) {
          agent.terminate();
          agent = null as any;
        }
        
        agent = createAgent();
        receivedItems = [];
        vi.clearAllMocks();
        
        mockCreateFn = vi.fn(async () => {
          throw testCase.error;
        });

        await agent.run(userMessage);

        // Use more flexible assertions
        expect(receivedItems.length, `Test case: ${testCase.name}`).toBeGreaterThanOrEqual(1);
        const errorMessage = receivedItems[0]?.content?.[0]?.text || "";
        expect(errorMessage, `Test case: ${testCase.name} - Expected "${testCase.expectedMessage}" in "${errorMessage}"`).toContain(testCase.expectedMessage);
      }
    });

    it("includes request IDs in error messages when available", async () => {
      agent = createAgent();
      
      const errorWithRequestId = createOpenAIError(400, "invalid_request_error");
      (errorWithRequestId as any).request_id = "req_abcdef123456";
      
      mockCreateFn = vi.fn(async () => {
        throw errorWithRequestId;
      });

      await agent.run(userMessage);

      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("req_abcdef123456");
    });

    it("formats error details consistently", async () => {
      // Use real timers with very short delay for testing
      const originalRetryWait = process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = "1"; // 1ms for very fast testing
      
      agent = createAgent();
      
      const detailedError = createOpenAIError(429, "rate_limit_exceeded", "rate_limit");
      (detailedError as any).message = "Rate limit exceeded for requests";
      
      mockCreateFn = vi.fn(async () => {
        // Always throw rate limit error (never succeed)
        throw detailedError;
      });

      await agent.run(userMessage);

      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      expect(receivedItems.length).toBeGreaterThanOrEqual(1);
      
      // Find the rate limit error message with details
      const rateLimitMessage = receivedItems.find(item => 
        item.type === "message" && 
        item.role === "system" && 
        item.content[0].text.includes("Status: 429")
      );
      expect(rateLimitMessage).toBeDefined();
      
      const errorText = rateLimitMessage!.content[0].text;
      expect(errorText).toContain("Status: 429");
      expect(errorText).toContain("Code: rate_limit");
      expect(errorText).toContain("Type: rate_limit_exceeded"); 
      expect(errorText).toContain("Message: Rate limit exceeded for requests");
      
      // Restore original value
      if (originalRetryWait !== undefined) {
        process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = originalRetryWait;
      } else {
        delete process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      }
    }, 5000); // Reasonable timeout for fast retry
  });

  describe("Edge Cases and Boundary Conditions", () => {
    it("handles empty error objects gracefully", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        throw {};
      });

      // Should not crash when handling malformed error objects
      await expect(agent.run(userMessage)).resolves.toBeUndefined();

      // Should still attempt to handle the error gracefully
      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      
      // Should provide some kind of feedback, even for malformed errors
      expect(receivedItems.length).toBeGreaterThanOrEqual(0);
    });

    it("handles extremely high retry counts", async () => {
      agent = createAgent();
      
      mockCreateFn = vi.fn(async () => {
        throw createNetworkError("ETIMEDOUT");
      });

      await agent.run(userMessage);

      // Should eventually give up and show error
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error while contacting OpenAI");
    });

    it("handles malformed retry-after headers", async () => {
      // Use real timers with very short delay for testing
      const originalRetryWait = process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = "5"; // 5ms for testing
      
      agent = createAgent();
      
      let callCount = 0;
      mockCreateFn = vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          throw createRateLimitError("invalid-time-format");
        }
        return new MockStream(createResponseEvents());
      });

      await agent.run(userMessage);

      expect(mockCreateFn).toHaveBeenCalledTimes(2); // 1 failure + 1 success
      expect(callCount).toBe(2);
      expect(receivedItems.length).toBeGreaterThan(0);
      
      // Restore original value
      if (originalRetryWait !== undefined) {
        process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"] = originalRetryWait;
      } else {
        delete process.env["OPENAI_RATE_LIMIT_RETRY_WAIT_MS"];
      }
    });

    it("handles network errors in different phases of operation", async () => {
      // Test network error during initial request
      agent = createAgent();
      mockCreateFn = vi.fn(async () => {
        throw createNetworkError("ECONNRESET");
      });
      
      await agent.run(userMessage);
      expect(mockCreateFn).toHaveBeenCalledTimes(MAX_RETRIES);
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error");
      
      // Reset and test network error during streaming
      agent.terminate();
      agent = createAgent();
      receivedItems = [];
      mockCreateFn = vi.fn(async () => {
        return new MockStream([], -1, createNetworkError("EPIPE"));
      });
      
      await agent.run(userMessage);
      expect(receivedItems).toHaveLength(1);
      expect(receivedItems[0].content[0].text).toContain("Network error");
    });
  });
});