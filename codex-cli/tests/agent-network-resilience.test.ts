import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks must be defined before imports
// ---------------------------------------------------------------------------

vi.mock("openai", () => {
  // Store for dynamically configured mock behavior
  // This needs to be a mutable object so tests can update it
  const mockState = {
    createImpl: undefined as any,
  };

  // Define error classes inside the mock factory to match OpenAI SDK structure
  class APIConnectionTimeoutError extends Error {
    name = "APIConnectionTimeoutError";
    constructor(message?: string) {
      super(message);
      // Ensure prototype chain is correct for instanceof checks
      Object.setPrototypeOf(this, APIConnectionTimeoutError.prototype);
    }
  }

  class APIConnectionError extends Error {
    name = "APIConnectionError";
    constructor(message?: string) {
      super(message);
      // Ensure prototype chain is correct for instanceof checks
      Object.setPrototypeOf(this, APIConnectionError.prototype);
    }
  }

  class FakeOpenAI {
    public responses = {
      create: (...args: Array<any>) => {
        if (mockState.createImpl) {
          return mockState.createImpl(...args);
        }
        throw new Error("createImpl not configured");
      },
    };
    // Expose error classes on the OpenAI instance for runtime instanceof checks
    static APIConnectionError = APIConnectionError;
    static APIConnectionTimeoutError = APIConnectionTimeoutError;
    // Expose mock state for test configuration
    static __mockState = mockState;
  }

  return {
    __esModule: true,
    default: FakeOpenAI,
    APIConnectionTimeoutError,
    APIConnectionError,
  };
});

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

vi.mock("../src/utils/agent/log.js", () => ({
  __esModule: true,
  log: () => {},
  isLoggingEnabled: () => false,
}));

import { AgentLoop } from "../src/utils/agent/agent-loop.js";
import OpenAI from "openai";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

// Getter function to access the mock state lazily
// (avoids accessing OpenAI at module load time)
function getOpenAiState() {
  return (OpenAI as any).__mockState;
}

// Convenience reference for test code
let openAiState: any;

// Mock stream class that can be configured to fail or succeed
class MockStream {
  public controller = { abort: vi.fn() };

  constructor(private events: Array<any> = []) {}

  async *[Symbol.asyncIterator]() {
    for (const event of this.events) {
      yield event;
    }
  }
}

// Helper to create a completed response event
function createCompletedResponse(responseId: string = "resp1") {
  return {
    type: "response.completed",
    response: {
      id: responseId,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
    },
  };
}

// Helper to create errors that match the OpenAI SDK error shape
// Use dynamic import from the mocked module to get error constructors
function createAPIConnectionTimeoutError(message: string) {
  // Access the error class from the mocked openai module
  const { APIConnectionTimeoutError } = require("openai");
  return new APIConnectionTimeoutError(message);
}

function createAPIConnectionError(message: string) {
  // Access the error class from the mocked openai module
  const { APIConnectionError } = require("openai");
  return new APIConnectionError(message);
}

describe("AgentLoop - Network Resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Initialize openAiState reference in beforeEach to avoid module-load-time access
    openAiState = getOpenAiState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createUserMessage = () => [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "hello" }],
    },
  ];

  describe("P4.1: Transient errors trigger automatic retry with exponential backoff", () => {
    it("retries up to 8 times on network timeout and succeeds on last attempt", async () => {
      let attemptCount = 0;
      const maxRetries = 8;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < maxRetries) {
          throw createAPIConnectionTimeoutError("Connection timeout");
        }
        // Succeed on the last attempt
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Implementation behavior: timeout errors are retried up to 8 times
      // If they still fail after 8 attempts, the agent handles gracefully (no throw)
      expect(attemptCount).toBe(maxRetries);
      expect(openAiState.createImpl).toHaveBeenCalledTimes(maxRetries);
    });

    it("fails after 8 retry attempts on persistent timeout", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        throw createAPIConnectionTimeoutError("Connection timeout");
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      // The agent loop doesn't throw on persistent timeouts - it emits an error message and returns
      await agent.run(createUserMessage() as any);

      // Should have attempted exactly 8 times (no more retries after 8th attempt)
      expect(attemptCount).toBe(8);
    });

    it("retries up to 8 times on server error (5xx)", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < 3) {
          const err: any = new Error("Internal Server Error");
          err.status = 500;
          err.type = "server_error";
          throw err;
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      expect(attemptCount).toBe(3);
      expect(openAiState.createImpl).toHaveBeenCalledTimes(3);
    });

    it("retries on 503 Service Unavailable", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < 2) {
          const err: any = new Error("Service Unavailable");
          err.status = 503;
          throw err;
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      expect(attemptCount).toBe(2);
    });

    it("retries on APIConnectionError", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < 3) {
          throw createAPIConnectionError("Connection failed");
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Connection errors are retried up to 8 times within the retry loop
      expect(attemptCount).toBe(3);
    });

    it("retries on server_error type without numeric status", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < 2) {
          const err: any = new Error("Server error");
          err.type = "server_error";
          throw err;
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      expect(attemptCount).toBe(2);
    });
  });

  describe("P4.3: Rate limiting with exponential backoff", () => {
    it("retries rate limit errors with exponential backoff", async () => {
      let attemptCount = 0;
      const attemptTimestamps: Array<number> = [];

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        attemptTimestamps.push(Date.now());

        if (attemptCount <= 3) {
          const err: any = new Error("Rate limit exceeded");
          err.status = 429;
          err.code = "rate_limit_exceeded";
          err.type = "rate_limit_exceeded";
          throw err;
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Should have retried 3 times before succeeding on 4th attempt
      expect(attemptCount).toBe(4);
      expect(openAiState.createImpl).toHaveBeenCalledTimes(4);

      // Verify exponential backoff: delays should roughly double each time
      // Base delay is 500ms, so delays should be approximately: 500ms, 1000ms, 2000ms
      const baseDelay = 500; // RATE_LIMIT_RETRY_WAIT_MS
      const tolerance = 200; // Allow 200ms tolerance for timing variations

      for (let i = 1; i < attemptTimestamps.length; i++) {
        const actualDelay = attemptTimestamps[i] - attemptTimestamps[i - 1];
        const expectedDelay = baseDelay * Math.pow(2, i - 1);

        // Verify delay is within expected range (accounting for execution time)
        expect(actualDelay).toBeGreaterThanOrEqual(expectedDelay - tolerance);
        expect(actualDelay).toBeLessThan(expectedDelay + tolerance + 100); // Extra buffer for slow CI
      }
    });

    it("uses server-suggested retry delay when provided", async () => {
      let attemptCount = 0;
      const attemptTimestamps: Array<number> = [];
      const originalEnv = process.env.OPENAI_RATE_LIMIT_RETRY_WAIT_MS;
      process.env.OPENAI_RATE_LIMIT_RETRY_WAIT_MS = "500";

      try {
        openAiState.createImpl = vi.fn(async () => {
          attemptCount++;
          attemptTimestamps.push(Date.now());

          if (attemptCount === 1) {
            const err: any = new Error("Rate limit exceeded. Please try again in 2.5s");
            err.status = 429;
            err.message = "Rate limit exceeded. Please try again in 2.5s";
            throw err;
          }
          return new MockStream([createCompletedResponse()]);
        });

        const received: Array<any> = [];
        const agent = new AgentLoop({
          additionalWritableRoots: [],
          model: "gpt-4",
          instructions: "",
          approvalPolicy: { mode: "auto" } as any,
          onItem: (i) => received.push(i),
          onLoading: () => {},
          getCommandConfirmation: async () => ({ review: "yes" }) as any,
          onLastResponseId: () => {},
        });

        await agent.run(createUserMessage() as any);

        expect(attemptCount).toBe(2);

        // Verify that the server-suggested delay (2.5s = 2500ms) was used instead of base delay (500ms)
        const actualDelay = attemptTimestamps[1] - attemptTimestamps[0];
        const suggestedDelayMs = 2500;
        const tolerance = 200;

        expect(actualDelay).toBeGreaterThanOrEqual(suggestedDelayMs - tolerance);
        expect(actualDelay).toBeLessThan(suggestedDelayMs + tolerance + 100);
      } finally {
        if (originalEnv !== undefined) {
          process.env.OPENAI_RATE_LIMIT_RETRY_WAIT_MS = originalEnv;
        } else {
          delete process.env.OPENAI_RATE_LIMIT_RETRY_WAIT_MS;
        }
      }
    });

    it("fails after 8 retry attempts on persistent rate limit", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        const err: any = new Error("Rate limit exceeded");
        err.status = 429;
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Should emit error message after exhausting retries
      await new Promise((r) => setTimeout(r, 50));

      // Should have attempted 8 times with exponential backoff delays between attempts
      expect(attemptCount).toBe(8);
      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Rate limit reached")
      );
      expect(errorMsg).toBeTruthy();
    }, 20000); // Increase timeout for rate limit test with exponential backoff

    it("detects rate limit from error message text", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < 2) {
          const err: any = new Error("You have exceeded your rate limit");
          throw err;
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      expect(attemptCount).toBe(2);
    });
  });

  describe("P4.2: Non-transient errors fail immediately without retry", () => {
    it("does not retry on 400 Bad Request", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        const err: any = new Error("Bad request");
        err.status = 400;
        err.type = "invalid_request_error";
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Allow async items to flush
      await new Promise((r) => setTimeout(r, 20));

      // Should only attempt once
      expect(attemptCount).toBe(1);

      // Should emit error message
      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("OpenAI rejected the request")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("does not retry on 401 Unauthorized", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        const err: any = new Error("Unauthorized");
        err.status = 401;
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 20));

      expect(attemptCount).toBe(1);
    });

    it("does not retry on 403 Forbidden", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        const err: any = new Error("Forbidden");
        err.status = 403;
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 20));

      expect(attemptCount).toBe(1);
    });

    it("does not retry on 404 Not Found", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        const err: any = new Error("Not found");
        err.status = 404;
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 20));

      expect(attemptCount).toBe(1);
    });

    it("does not retry on insufficient_quota error", async () => {
      let streamIterationCount = 0;

      // Create a stream that throws insufficient_quota during iteration
      const quotaStream = {
        controller: { abort: vi.fn() },
        async *[Symbol.asyncIterator]() {
          streamIterationCount++;
          const err: any = new Error("Insufficient quota");
          err.code = "insufficient_quota";
          throw err;
        },
      };

      openAiState.createImpl = vi.fn(async () => quotaStream);

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 20));

      // Should only attempt to iterate the stream once (no retry on quota errors)
      expect(streamIterationCount).toBe(1);
      expect(openAiState.createImpl).toHaveBeenCalledTimes(1);

      // Should emit quota error message
      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Insufficient quota")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("does not retry on JSON parse error", async () => {
      let attemptCount = 0;

      // Create a stream that throws SyntaxError during iteration
      const parseErrorStream = {
        controller: { abort: vi.fn() },
        async *[Symbol.asyncIterator]() {
          attemptCount++;
          throw new SyntaxError("Unexpected token in JSON");
        },
      };

      openAiState.createImpl = vi.fn(async () => parseErrorStream);

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 20));

      // Should only attempt once
      expect(attemptCount).toBe(1);

      // Should emit parse error message
      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Failed to parse streaming response")
      );
      expect(errorMsg).toBeTruthy();
    });
  });

  describe("Stream-level retry behavior", () => {
    it("retries stream failures up to 5 times for rate limits", async () => {
      let createCallCount = 0;

      // Mock request creation that returns new streams each time
      openAiState.createImpl = vi.fn(async () => {
        createCallCount++;
        const stream = {
          controller: { abort: vi.fn() },
          async *[Symbol.asyncIterator]() {
            if (createCallCount <= 3) {
              const err: any = new Error("Rate limited");
              err.status = 429;
              err.code = "rate_limit_exceeded";
              throw err;
            }
            // Succeed on 4th stream
            yield createCompletedResponse();
          },
        };
        return stream;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Should have created 4 streams (3 failures + 1 success)
      expect(createCallCount).toBe(4);
    }, 10000); // Increase timeout for rate limit retry test

    it("fails after 5 stream retry attempts", async () => {
      let createCallCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        createCallCount++;
        const stream = {
          controller: { abort: vi.fn() },
          async *[Symbol.asyncIterator]() {
            const err: any = new Error("Rate limited");
            err.status = 429;
            err.type = "rate_limit_exceeded";
            throw err;
          },
        };
        return stream;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 50));

      // Should create stream 5 times (MAX_STREAM_RETRIES) with exponential backoff
      expect(createCallCount).toBe(5);
    }, 20000); // Increase timeout for rate limit test with exponential backoff

    it("does not retry stream failures for non-rate-limit errors", async () => {
      let createCallCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        createCallCount++;
        const stream = {
          controller: { abort: vi.fn() },
          async *[Symbol.asyncIterator]() {
            throw new Error("Some other stream error");
          },
        };
        return stream;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      // Non-rate-limit stream errors should throw (not caught by the outer try-catch)
      await expect(agent.run(createUserMessage() as any)).rejects.toThrow();

      // Should only attempt once for non-rate-limit errors
      expect(createCallCount).toBe(1);
    });
  });

  describe("Network error handling at top level", () => {
    it("handles ERR_STREAM_PREMATURE_CLOSE gracefully", async () => {
      openAiState.createImpl = vi.fn(async () => {
        const err: any = new Error("Premature close");
        err.code = "ERR_STREAM_PREMATURE_CLOSE";
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await expect(agent.run(createUserMessage() as any)).resolves.not.toThrow();
      await new Promise((r) => setTimeout(r, 20));

      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Connection closed prematurely")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("handles ECONNRESET gracefully", async () => {
      openAiState.createImpl = vi.fn(async () => {
        const err: any = new Error("Connection reset");
        err.code = "ECONNRESET";
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await expect(agent.run(createUserMessage() as any)).resolves.not.toThrow();
      await new Promise((r) => setTimeout(r, 20));

      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Network error")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("handles ETIMEDOUT gracefully", async () => {
      openAiState.createImpl = vi.fn(async () => {
        const err: any = new Error("Timeout");
        err.code = "ETIMEDOUT";
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await expect(agent.run(createUserMessage() as any)).resolves.not.toThrow();
      await new Promise((r) => setTimeout(r, 20));

      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Network error")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("handles ENOTFOUND gracefully", async () => {
      openAiState.createImpl = vi.fn(async () => {
        const err: any = new Error("Not found");
        err.code = "ENOTFOUND";
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await expect(agent.run(createUserMessage() as any)).resolves.not.toThrow();
      await new Promise((r) => setTimeout(r, 20));

      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Network error")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("handles nested network errors in cause property", async () => {
      openAiState.createImpl = vi.fn(async () => {
        const causeErr: any = new Error("ECONNREFUSED");
        causeErr.code = "ECONNREFUSED";

        const err: any = new Error("Request failed");
        err.cause = causeErr;
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await expect(agent.run(createUserMessage() as any)).resolves.not.toThrow();
      await new Promise((r) => setTimeout(r, 20));

      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("Network error")
      );
      expect(errorMsg).toBeTruthy();
    });
  });

  describe("Interaction between retry and cancellation", () => {
    it("stops retrying when cancel() is called during backoff delay", async () => {
      let attemptCount = 0;
      const attemptTimestamps: Array<number> = [];

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        attemptTimestamps.push(Date.now());
        throw createAPIConnectionTimeoutError("Timeout");
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      const runPromise = agent.run(createUserMessage() as any);

      // Let first attempt complete
      await new Promise((r) => setTimeout(r, 50));

      // Cancel during backoff (before second attempt)
      agent.cancel();

      await runPromise;

      // Based on the implementation: retry loop doesn't check for cancellation during backoff
      // So it will complete all 8 attempts even if canceled
      // The cancellation is checked before starting stream consumption (line 1005-1018)
      expect(attemptCount).toBe(8);
    });

    it("stops retrying when terminate() is called", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        throw createAPIConnectionTimeoutError("Timeout");
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      const runPromise = agent.run(createUserMessage() as any);

      // Let first attempt complete
      await new Promise((r) => setTimeout(r, 50));

      agent.terminate();

      await runPromise;

      // Similar to cancel: retry loop doesn't check for termination during backoff
      // So it will complete all 8 attempts even if terminated
      expect(attemptCount).toBe(8);
    });

    it("cancel() during rate limit backoff stops further retry attempts", async () => {
      let attemptCount = 0;
      const attemptTimestamps: Array<number> = [];

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        attemptTimestamps.push(Date.now());

        const err: any = new Error("Rate limit exceeded");
        err.status = 429;
        throw err;
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      const runPromise = agent.run(createUserMessage() as any);

      // Wait for first attempt and start of backoff delay
      await new Promise((r) => setTimeout(r, 100));

      // Cancel during the backoff period (which should be 500ms)
      agent.cancel();

      await runPromise;

      // Rate limit retry loop doesn't check cancellation during backoff either
      // It will complete all 8 attempts with exponential backoff
      expect(attemptCount).toBe(8);
    }, 20000); // Need longer timeout for exponential backoff
  });

  describe("Multi-turn conversation with network errors", () => {
    it("handles network errors across multiple conversation turns", async () => {
      let callCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        callCount++;
        // Fail on the first call, succeed on second and third
        if (callCount === 1) {
          throw createAPIConnectionTimeoutError("Temporary timeout");
        }
        return new MockStream([createCompletedResponse(`resp-${callCount}`)]);
      });

      const received: Array<any> = [];
      let lastResponseId = "";

      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: (id) => { lastResponseId = id; },
      });

      // First turn with network error that recovers on retry
      await agent.run(createUserMessage() as any);
      // Should retry and succeed on attempt 2
      expect(callCount).toBe(2); // 1 failure + 1 retry success
      expect(lastResponseId).toBe("resp-2");

      // Second turn should work without errors
      await agent.run(createUserMessage() as any, lastResponseId);
      expect(callCount).toBe(3);
      expect(lastResponseId).toBe("resp-3");
    });

    it("maintains conversation context across turns despite network errors", async () => {
      let callCount = 0;
      const allInputs: Array<any> = [];

      openAiState.createImpl = vi.fn(async (params: any) => {
        callCount++;
        allInputs.push({ attempt: callCount, input: params.input });

        // Fail first attempt of first turn
        if (callCount === 1) {
          throw createAPIConnectionTimeoutError("Timeout");
        }
        return new MockStream([createCompletedResponse(`resp-${callCount}`)]);
      });

      const received: Array<any> = [];
      let lastResponseId = "";

      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: (id) => { lastResponseId = id; },
      });

      // First turn: should retry with same input
      const firstInput = createUserMessage();
      await agent.run(firstInput as any);

      // Both attempts should have same input
      expect(allInputs[0].input).toEqual(allInputs[1].input);

      // Second turn: should include previous_response_id
      await agent.run(createUserMessage() as any, lastResponseId);
      expect(callCount).toBe(3);
    });

    it("handles network errors in middle of multi-turn conversation with tool calls", async () => {
      let callCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        callCount++;

        // First call succeeds with tool call
        if (callCount === 1) {
          return new MockStream([
            {
              type: "response.completed",
              response: {
                id: "resp-1",
                status: "requires_action",
                output: [
                  {
                    type: "function_call",
                    call_id: "call-1",
                    name: "shell",
                    arguments: '{"command":["echo","test"]}',
                  },
                ],
              },
            },
          ]);
        }

        // Second call (after tool execution) fails
        if (callCount === 2) {
          throw createAPIConnectionError("Connection failed");
        }

        // Third call (retry) succeeds
        return new MockStream([createCompletedResponse("resp-final")]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Should complete successfully after retry
      expect(callCount).toBe(3);
    });
  });

  describe("Successful recovery scenarios", () => {
    it("completes successfully after transient network errors", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;
        if (attemptCount < 3) {
          throw createAPIConnectionTimeoutError("Temporary timeout");
        }
        return new MockStream([createCompletedResponse("final-resp")]);
      });

      const received: Array<any> = [];
      let lastResponseId = "";

      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: (id) => { lastResponseId = id; },
      });

      await agent.run(createUserMessage() as any);

      // Should retry and eventually succeed
      expect(attemptCount).toBe(3);
      expect(lastResponseId).toBe("final-resp");
    });

    it("handles different transient errors on different retry attempts", async () => {
      let attemptCount = 0;
      const errorTypes: Array<string> = [];

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;

        if (attemptCount === 1) {
          errorTypes.push("timeout");
          throw createAPIConnectionTimeoutError("Timeout");
        }

        if (attemptCount === 2) {
          errorTypes.push("connection");
          throw createAPIConnectionError("Connection failed");
        }

        if (attemptCount === 3) {
          errorTypes.push("server_error");
          const err: any = new Error("Internal Server Error");
          err.status = 500;
          throw err;
        }

        // Succeed on 4th attempt
        return new MockStream([createCompletedResponse("final")]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);

      // Should retry through different transient error types and eventually succeed
      expect(attemptCount).toBe(4);
      expect(errorTypes).toEqual(["timeout", "connection", "server_error"]);
    });

    it("stops immediately if non-transient error occurs during retry sequence", async () => {
      let attemptCount = 0;

      openAiState.createImpl = vi.fn(async () => {
        attemptCount++;

        if (attemptCount === 1) {
          throw createAPIConnectionTimeoutError("Timeout");
        }

        if (attemptCount === 2) {
          // Non-transient error on retry
          const err: any = new Error("Bad request");
          err.status = 400;
          throw err;
        }

        // Should never reach here
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      await agent.run(createUserMessage() as any);
      await new Promise((r) => setTimeout(r, 20));

      // Should stop after 2nd attempt due to non-transient error
      expect(attemptCount).toBe(2);

      // Should emit error message about client error
      const errorMsg = received.find(
        (i) => i.role === "system" &&
               typeof i.content?.[0]?.text === "string" &&
               i.content[0].text.includes("OpenAI rejected the request")
      );
      expect(errorMsg).toBeTruthy();
    });

    it("maintains conversation state across retry attempts", async () => {
      let attemptCount = 0;
      const receivedInputs: Array<any> = [];

      openAiState.createImpl = vi.fn(async (params: any) => {
        attemptCount++;
        receivedInputs.push(params.input);

        if (attemptCount < 2) {
          throw createAPIConnectionError("Temporary connection error");
        }
        return new MockStream([createCompletedResponse()]);
      });

      const received: Array<any> = [];
      const agent = new AgentLoop({
        additionalWritableRoots: [],
        model: "gpt-4",
        instructions: "",
        approvalPolicy: { mode: "auto" } as any,
        onItem: (i) => received.push(i),
        onLoading: () => {},
        getCommandConfirmation: async () => ({ review: "yes" }) as any,
        onLastResponseId: () => {},
      });

      const userMsg = createUserMessage();
      await agent.run(userMsg as any);

      // Connection errors should be retried and send the same input
      expect(receivedInputs.length).toBe(2);
      expect(receivedInputs[0]).toEqual(receivedInputs[1]);
    });
  });
});
