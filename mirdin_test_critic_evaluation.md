# Test Suite Evaluation: agent-network-resilience.test.ts

## Executive Summary

This test suite focuses on network resilience properties (P4.1, P4.2, P4.3) from the AgentLoop specification. The tests are generally well-structured and provide good evidence for retry behavior on transient errors and immediate failure on non-transient errors. However, there are notable gaps in coverage, some test quality issues, and the test suite does not address several important properties from the specification.

## Rubric 0: Design for Testability

**Evaluation: good**

The AgentLoop class is designed in a way that makes network resilience testing feasible:

- The class accepts callback functions (onItem, onLoading, etc.) which can be spied on during tests
- The OpenAI SDK is mockable at the module level
- The retry logic is contained within the run() method in a way that can be tested through the public interface

However, there are some testability concerns:

- The retry count constants (MAX_RETRIES = 8, MAX_STREAM_RETRIES = 5) are hardcoded within the implementation rather than being configurable, which makes certain tests artificially slow
- The RATE_LIMIT_RETRY_WAIT_MS is configurable via environment variable, which is good for testing but creates a side-channel dependency
- Some timing-dependent behavior (like the 3ms delays for staging items) makes tests rely on setTimeout calls with arbitrary delays

**Minor issue:** The test suite manipulates process.env.OPENAI_RATE_LIMIT_RETRY_WAIT_MS but doesn't consistently restore it, which could cause test pollution (though one test does restore it properly).

## Rubric 1: Tests x Program Spec

**Evaluation: bad**

The test suite has a **significant mismatch** with the specification:

### Properties Tested (from spec):
- **P4.1: Transient errors trigger automatic retry with exponential backoff** - Well covered
- **P4.2: Non-transient errors fail immediately with user notification** - Partially covered
- **P4.3: Retry delays respect server guidance** - Covered

### Properties NOT Tested (but in spec):
- **P1.1: Lifecycle - terminate() behavior** - Not tested
- **P1.2: Multiple run() calls cannot execute concurrently** - Not tested
- **P2.1: cancel() provides graceful interruption** - Minimally tested (only interaction with retry)
- **P2.2: Cancelled runs complete cleanly** - Not tested
- **P3.1: Server storage enabled mode** - Not tested
- **P3.2: Server storage disabled mode** - Not tested
- **P5.1: Every tool call receives exactly one output** - Not tested
- **P5.2: Tool calls execute sequentially** - Not tested
- **P6.1: UI updates are delivered in order** - Not tested
- **P6.2: Conversation turns continue until no new tool calls** - Not tested

### Specific Issues:

1. **No explicit mapping between tests and properties**: While the test suite has describe blocks labeled with property numbers (e.g., "P4.1: ..."), there's no documentation explaining:
   - Why only network resilience properties are tested
   - Where other properties are tested (if at all)
   - Which edge cases within each property are considered important

2. **Incomplete coverage of P4.2**: The spec states "Non-transient errors fail immediately with user notification", but:
   - The test for insufficient_quota (lines 567-623) has a convoluted setup where it creates two separate AgentLoop instances, which seems to be testing the wrong thing
   - Parse error test (lines 625-664) correctly tests SyntaxError but only checks for error message emission, not that it fails immediately (doesn't verify no retries occurred at request level)

3. **Missing interaction tests**: The spec describes complex interactions (e.g., between cancellation and retry, between storage modes and retry), but most of these aren't tested

4. **Stream-level vs Request-level retry**: The implementation has two retry loops (request creation and stream consumption), but it's not clear from the spec or tests whether this dual-layer retry is intentional or whether the tests verify the right behavior at each layer.

## Rubric 2a: Test Flakiness

**Evaluation: not_sure**

The tests use timing-dependent assertions with `setTimeout` delays:

```typescript
await new Promise((r) => setTimeout(r, 20));
await new Promise((r) => setTimeout(r, 50));
```

These delays appear to be waiting for async item emission to complete. However:

- **Concern**: The delays are arbitrary and may not be sufficient on slower CI systems or under load
- **Concern**: Some tests have 10-second timeouts (lines 410, 706, 742), suggesting the authors are aware of timing issues
- **Not tested**: The tests don't appear to have been run repeatedly to verify they don't fail sporadically

The tests would be more robust if they:
- Used explicit promises/callbacks to wait for item emission rather than arbitrary timeouts
- Or used a testing utility that polls for conditions with a timeout

I cannot definitively say these tests are flaky without running them repeatedly, but they have characteristics that often lead to flakiness.

## Rubric 2b: Test Brittleness

**Evaluation: good with concerns**

### Good aspects:

The tests generally validate abstract behavior rather than implementation details:
- They check attempt counts and call counts, which directly correspond to the retry specification
- They verify that error messages are emitted to users (though see concerns below)
- They mock the OpenAI client at the module boundary, which is the appropriate level of abstraction

### Concerns:

1. **Error message text checking**: Many tests check for specific error message strings:
   ```typescript
   i.content[0].text.includes("Rate limit reached")
   i.content[0].text.includes("OpenAI rejected the request")
   ```
   These are brittle because they depend on the exact wording of user-facing messages. The spec explicitly states "Specific error message text" is NOT part of the specification (line 154 in spec). Better approach: check that a system-role error message was emitted, but not the exact text.

2. **Mock implementation details**: The tests use `openAiState.createSpy` and `openAiState.streamGenerator` as shared state, which tightly couples the tests to the mock setup. If the mock structure changes, all tests break.

3. **AsyncIterator protocol**: The MockStream class implements `[Symbol.asyncIterator]()`, which is correct, but the tests rely on this specific protocol. If the implementation changed to use a different streaming mechanism, these tests would need significant updates.

4. **Role and content structure**: Tests check `i.role === "system"` and `i.content?.[0]?.text`, which assumes a specific structure for error messages. This is somewhat implementation-specific.

### Why not "bad":

Despite these concerns, the tests don't check truly internal details like:
- Private field names or internal state
- The specific OpenAI SDK methods called
- Internal helper functions
- The exact structure of API requests (though checking `receivedInputs` in one test comes close)

## Rubric 2c: Evidence Strength

**Evaluation: good with concerns**

### Strong evidence:

1. **Retry count tests** (lines 123-152, 154-178): These provide strong evidence that:
   - The system retries up to 8 times for timeouts
   - It fails after exactly 8 attempts
   - By testing boundary conditions (succeeds on 8th attempt, fails after 8 attempts), they give good confidence

2. **Error type discrimination** (lines 180-299): Tests for different server errors (500, 503, APIConnectionError, server_error type) provide good evidence that the retry logic correctly identifies transient errors

3. **Non-retry tests** (lines 443-664): Multiple tests verify different 4xx status codes don't retry, providing good evidence for the negative case

### Weak evidence:

1. **Exponential backoff verification**: The test on lines 302-335 ("retries rate limit errors with exponential backoff") doesn't actually verify exponential backoff:
   ```typescript
   const delays: Array<number> = [];  // declared but never used!
   ```
   The test only checks that retries happen, not that delays increase exponentially. This is a **significant gap**.

2. **Server-suggested delay**: The test on lines 337-374 sets `OPENAI_RATE_LIMIT_RETRY_WAIT_MS` but doesn't verify that the suggested delay from the error message ("2.5s") is actually used. It only verifies that retry happens after an error with that message.

3. **Insufficient quota test** (lines 567-623): The test setup is confusing. It creates two separate AgentLoop instances, and it's not clear what the test is actually verifying. The evidence provided is too weak to be confident about insufficient_quota handling.

4. **Interaction between retry and cancellation** (lines 933-1001): These tests verify that `attemptCount < 8` after cancellation, but this is weak evidence. A more precise test would verify:
   - The exact number of attempts before cancellation
   - That no further attempts occur after cancellation
   - That the cancellation is properly signaled to the retry loop

### Missing evidence:

- **No verification of retry timing**: None of the tests actually measure or verify the delays between retries
- **No verification of concurrent request prevention**: Tests don't verify that multiple run() calls can't execute concurrently (P1.2)
- **No verification of conversation state preservation across retries** (except one test on lines 1035-1067, which is good)

## Rubric 2d: Irrelevant Tests

**Evaluation: good**

The tests appear relevant to the system under test. Each test targets a specific error handling or retry behavior that is part of the AgentLoop's responsibility. I don't see any tests that check for things that:
- Are already guaranteed by the type system
- Are the responsibility of dependencies (OpenAI SDK)
- Are unrealistic scenarios

The test suite appropriately focuses on network resilience at the API connection level, which is the stated scope (from mirdin_testing_scratchpad.md, line 20).

## Rubric 2e: Testing What They Claim

**Evaluation: bad**

Several tests don't actually test what they claim:

1. **"retries rate limit errors with exponential backoff"** (lines 302-335):
   - **Claim**: Tests exponential backoff
   - **Reality**: Only tests that retries happen, not that backoff is exponential
   - The `delays` array is declared but never populated or checked

2. **"uses server-suggested retry delay when provided"** (lines 337-374):
   - **Claim**: Tests that server-suggested delay is used
   - **Reality**: Only tests that retry succeeds after an error with a suggested delay in the message; doesn't verify the delay was actually used or respected
   - Setting OPENAI_RATE_LIMIT_RETRY_WAIT_MS affects the base delay, but the test doesn't verify which delay (base or suggested) was actually used

3. **"does not retry on insufficient_quota error"** (lines 567-623):
   - **Claim**: Tests that insufficient_quota doesn't retry
   - **Reality**: The test structure is confusing; it creates two agents and runs both; it's not clear what's being tested
   - The first agent seems irrelevant to what's being tested

4. **"maintains conversation state across retry attempts"** (lines 1035-1067):
   - **Claim**: Tests conversation state maintenance
   - **Reality**: Only tests that the same input is sent on both attempts, which is one aspect of state maintenance but doesn't verify:
     - That transcript is preserved
     - That pendingAborts are preserved
     - That lastResponseId is maintained correctly

5. **Mock setup issues**: Some tests have mock implementations that return immediately, making it impossible to test certain behaviors:
   - The cancellation tests (lines 934-968, 970-1000) use 100ms delays to "simulate slow request", but the actual implementation uses exponential backoff with much longer delays. The test might pass even if cancellation during backoff doesn't work correctly.

## Rubric 2f: Redundant Tests

**Evaluation: good**

The tests don't appear significantly redundant. Each test covers a different error condition or scenario:
- Different transient error types (timeout, connection error, 5xx status codes)
- Different non-transient error types (400, 401, 403, 404, parse error, quota error)
- Different network error codes (ERR_STREAM_PREMATURE_CLOSE, ECONNRESET, etc.)

Some overlap is intentional and valuable:
- Testing multiple 4xx codes ensures the logic doesn't accidentally retry some but not others
- Testing both APIConnectionTimeoutError and APIConnectionError ensures both are treated as transient

The only potentially redundant tests are:
- Lines 212-240 (503 Service Unavailable) and lines 180-210 (500 Internal Server Error) - both test 5xx retries, but having both provides evidence that the status code range logic works correctly
- Multiple network error tests (lines 778-931) - but these test different error codes, so they're not truly redundant

## Rubric 3: Test Suite Coverage & Sufficiency

**Evaluation: bad**

### Input Space Partitioning:

The test suite does a good job partitioning the error space:
- **Transient errors**: timeout, connection error, 5xx status codes, rate limits
- **Non-transient errors**: 4xx status codes (except 429), parse errors, quota errors
- **Network errors**: various error codes (ECONNRESET, ETIMEDOUT, ENOTFOUND, etc.)

However, there are **significant gaps**:

1. **Success case variations**:
   - No test for successful request on first attempt (happy path)
   - No test for conversation turns with tool calls (which is a core AgentLoop responsibility)
   - No test for multi-turn conversations

2. **Retry boundary conditions**:
   - No test for exactly 8 retries succeeding (only test for < 8)
   - No test for stream retry boundary (exactly 5 attempts)

3. **Error recovery edge cases**:
   - What happens if retry succeeds after exactly 8 attempts? (Covered: lines 123-152)
   - What if different error types occur on different retry attempts? (Not covered)
   - What if error occurs during stream consumption after successful request creation? (Partially covered by stream retry tests)

4. **Timing and backoff**:
   - No verification that exponential backoff actually happens
   - No verification of specific delay values
   - No test that backoff respects minimum or maximum bounds (if any)

5. **Missing properties from specification**:
   - None of the lifecycle properties (P1.x)
   - None of the cancellation properties (P2.x) except minimal interaction tests
   - None of the conversation state properties (P3.x)
   - None of the tool execution properties (P5.x)
   - None of the event delivery properties (P6.x)

### Complex Scenarios:

**Evaluation: not_sure (leaning toward bad)**

The specification indicates the AgentLoop is a stateful system with complex behavior:
- Maintains conversation transcript
- Manages pending tool calls
- Coordinates multiple async operations (streaming, tool execution)
- Handles cancellation during various states

However, the test suite only tests network resilience in isolation. It doesn't test:
- Network errors during tool execution
- Network errors while transcript is being maintained
- Interaction between cancellation and retry
- Interaction between storage modes and retry
- Network errors in multi-turn conversations

The two "Interaction between retry and cancellation" tests (lines 933-1001) are a good start, but they're insufficient to verify complex scenarios.

### Overall Coverage:

The test suite provides **narrow but deep** coverage of network resilience, but **completely omits** testing for most other properties in the specification. This suggests:
1. Either the network resilience tests were written in isolation from a broader test suite
2. Or the other properties are tested elsewhere (but no evidence of this was provided)
3. Or the other properties are untested (which would be a major gap)

From the scratchpad (mirdin_testing_scratchpad.md), the user explicitly requested: "Write tests for the network resilience of the agent loop... specifically, network resilience re the connection to the OpenAI API." So the narrow focus is intentional. However, without tests for the broader AgentLoop behavior, we can't have confidence that the system as a whole works correctly.

## Rubric 4: Test Structure & Organization

**Evaluation: good**

The test suite is well-structured:

### Logical Grouping:

Tests are organized into describe blocks that correspond to specification properties:
```typescript
describe("P4.1: Transient errors trigger automatic retry with exponential backoff")
describe("P4.3: Rate limiting with exponential backoff")
describe("P4.2: Non-transient errors fail immediately without retry")
describe("Stream-level retry behavior")
describe("Network error handling at top level")
describe("Interaction between retry and cancellation")
describe("Successful recovery scenarios")
```

This structure makes it easy to:
- Find tests for a specific property
- Understand what aspects are tested
- Identify gaps (e.g., no describe block for P1, P2, P3, P5, P6)

### Within-Group Organization:

Within each describe block, tests are organized by error type or scenario:
- Different timeout conditions
- Different HTTP status codes
- Different error detection mechanisms

### Test Naming:

Test names are descriptive and clearly state what's being tested:
- "retries up to 8 times on network timeout and succeeds on last attempt"
- "does not retry on 400 Bad Request"
- "handles nested network errors in cause property"

### Issues:

1. **No explicit connection to specification**: While the describe blocks mention property numbers, there's no documentation linking back to the full specification or explaining what each property means

2. **Inconsistent structure**: Some tests verify both retry behavior and error message emission, while others only verify one or the other. It would be clearer to separate these concerns.

3. **Setup duplication**: Every test creates an AgentLoop with nearly identical parameters. This could be extracted to a helper function to reduce duplication and make the test structure clearer.

4. **Mock state management**: The `openAiState` object is used to coordinate between the mock and the tests, but this pattern is not explained and could be confusing to readers.

## Rubric 5: Integration Testing (Optional)

**Evaluation: not_sure**

This rubric asks about integration testing with real dependencies, which is only applicable if it makes sense for the system.

### Component Interaction Testing (Mocks):

**Evaluation: good with concerns**

The tests mock the OpenAI SDK at the module level:
```typescript
vi.mock("openai", () => { ... })
```

This is appropriate for unit testing network resilience. The mock accurately models:
- The OpenAI client's responses.create() method
- The stream protocol (async iterable)
- Error types (APIConnectionTimeoutError, APIConnectionError)
- Error shapes (status codes, error types, messages)

**Concerns:**

1. **Mock accuracy**: Are the mock error shapes accurate to the real OpenAI SDK? The test creates errors manually with properties like `status`, `code`, `type`, but it's not clear if this matches the actual SDK error format. If the SDK changes its error format, these tests might pass while the real integration fails.

2. **Missing dependency mocks**: The tests mock approvals.js, format-command.js, and log.js, but these mocks are minimal (`() => {}` or fixed return values). If the implementation's interaction with these dependencies changes, tests might not catch issues.

3. **No verification of stream abort**: Tests track `stream.controller.abort` but never verify it's called. The spec (P2.1) says "Aborts network streams if active" during cancellation, but this isn't verified.

### Integration Testing:

**Evaluation: not_sure**

The test suite doesn't include integration tests with the real OpenAI API, which is appropriate for this type of testing. However:

1. **Missing**: There's no evidence of integration tests elsewhere that would verify:
   - The mock error shapes match real OpenAI errors
   - The retry logic works with the real OpenAI SDK
   - Network resilience works in the real network environment

2. **Cannot assess**: Without seeing the full test suite for the project, I cannot determine if integration tests exist elsewhere or if the project has an integration testing strategy.

3. **Recommendation**: For a system that depends heavily on external API behavior, it would be valuable to have:
   - A small set of integration tests that run against the real API (possibly gated or run less frequently)
   - Or contract tests that verify the mock matches the real API
   - Or documentation of manual testing procedures for network resilience

## Summary of Evaluations

| Rubric | Evaluation | Key Issues |
|--------|-----------|------------|
| 0. Design for Testability | good | Some hardcoded constants, timing dependencies |
| 1. Tests x Program Spec | **bad** | Only tests 3 of 14+ properties; no mapping to spec |
| 2a. Flakiness | not_sure | Relies on arbitrary setTimeout delays |
| 2b. Brittleness | good with concerns | Checks error message text; tightly coupled mocks |
| 2c. Evidence Strength | good with concerns | Doesn't verify exponential backoff or timing |
| 2d. Irrelevant Tests | good | All tests are relevant |
| 2e. Testing What They Claim | **bad** | Several tests don't verify what they claim |
| 2f. Redundancy | good | Minimal redundancy |
| 3. Coverage & Sufficiency | **bad** | Narrow focus; missing edge cases and complex scenarios |
| 4. Structure | good | Well-organized with clear grouping |
| 5. Integration Testing | not_sure | Good mocks but unclear if integration tests exist |

## Key Recommendations

### Critical (Must Fix):

1. **Fix tests that don't test what they claim**:
   - Actually verify exponential backoff delays (lines 302-335)
   - Actually verify server-suggested delays are used (lines 337-374)
   - Fix or remove the confusing insufficient_quota test (lines 567-623)

2. **Add missing retry behavior tests**:
   - Verify that different errors on different retry attempts are handled correctly
   - Verify retry timing (not just that retries happen, but when)
   - Test boundary conditions more thoroughly

3. **Document the test scope**:
   - Add a comment or documentation explaining why only network resilience is tested
   - Either add tests for other properties or document where they're tested
   - Create a test plan that maps all specification properties to tests

### Important (Should Fix):

4. **Reduce brittleness**:
   - Don't check exact error message text; check that an error message was emitted
   - Use more abstract assertions where possible

5. **Improve timing reliability**:
   - Replace `setTimeout` delays with explicit condition checking
   - Or use a testing utility that polls for conditions

6. **Add complex scenario tests**:
   - Network errors during multi-turn conversations
   - Network errors combined with tool execution
   - Network errors in different storage modes

### Nice to Have:

7. **Extract common test setup**:
   - Create helper function for AgentLoop creation
   - Create helper function for common assertion patterns

8. **Add integration test strategy**:
   - Document how mocks are verified against real API
   - Consider adding a small set of real API integration tests

9. **Improve test documentation**:
   - Add comments explaining why certain tests are structured the way they are
   - Document mock behavior and assumptions

## Conclusion

The test suite demonstrates good engineering practices in test organization and structure, and it provides decent coverage of basic retry scenarios. However, it has significant gaps:

1. **Tests don't match specification**: Only 3 of 14+ properties are tested
2. **Some tests don't verify what they claim**: Especially around timing and delays
3. **Missing complex scenarios**: No tests for interactions between features
4. **Overly narrow focus**: Network resilience is tested in isolation from other AgentLoop behavior

For a production system, this test suite would provide some confidence in basic retry logic, but would leave substantial uncertainty about:
- Whether the system works correctly in real-world scenarios
- Whether retry behavior interacts correctly with other features
- Whether edge cases are handled properly

The test suite should be viewed as a good start that needs significant expansion to provide adequate confidence in the system's correctness.
