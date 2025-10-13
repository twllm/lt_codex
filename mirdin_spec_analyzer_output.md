# AgentLoop Class Specification

## Overview
The AgentLoop class orchestrates interactions between a CLI client and an OpenAI-compatible API, managing conversation state, tool execution, error recovery, and network resilience.

## Public Interface

### Constructor
```typescript
constructor({
  model: string,
  provider?: string,
  config?: AppConfig,
  instructions?: string,
  approvalPolicy: ApprovalPolicy,
  disableResponseStorage?: boolean,
  onItem: (item: ResponseItem) => void,
  onLoading: (loading: boolean) => void,
  additionalWritableRoots: ReadonlyArray<string>,
  getCommandConfirmation: (command: Array<string>, applyPatch: ApplyPatchCommand | undefined) => Promise<CommandConfirmation>,
  onLastResponseId: (lastResponseId: string) => void
})
```

### Public Methods
- `run(input: Array<ResponseInputItem>, previousResponseId?: string): Promise<void>` - Execute conversation turn
- `cancel(): void` - Gracefully interrupt current operation
- `terminate(): void` - Permanently disable the instance

### Public Properties
- `sessionId: string` - Unique session identifier

## Specification

### 1. Lifecycle Properties

**P1.1**: After `terminate()` is called, the instance is permanently disabled
- All subsequent `run()` calls throw an error
- `cancel()` becomes a no-op
- All in-flight operations are aborted

**P1.2**: Multiple `run()` calls cannot execute concurrently on the same instance
- Only one active execution at a time
- New calls must wait for previous to complete or be cancelled

### 2. Cancellation Properties

**P2.1**: `cancel()` provides graceful interruption without corrupting state
- Aborts network streams if active
- Aborts tool executions if active
- Preserves conversation context for next run
- Does not affect terminated instances

**P2.2**: Cancelled runs complete cleanly
- No partial UI updates after cancellation
- Pending tool calls receive abort outputs in next run

### 3. Conversation State Properties

**P3.1**: When server storage is enabled (`disableResponseStorage === false`):
- Each request sends only new input items (delta)
- Uses `previous_response_id` to reference server-stored context
- Server maintains full conversation history

**P3.2**: When server storage is disabled (`disableResponseStorage === true`):
- Each request sends complete conversation history
- No `previous_response_id` parameter sent
- Client maintains local transcript
- System messages excluded from transcript

### 4. Error Recovery Properties

**P4.1**: Transient errors trigger automatic retry with exponential backoff
- Network timeouts retry up to 8 times
- Server errors (5xx) retry up to 8 times
- Rate limits retry with exponential backoff
- Stream failures retry up to 5 times

**P4.2**: Non-transient errors fail immediately with user notification
- Client errors (4xx except 429) do not retry
- Insufficient quota errors do not retry
- Parse errors do not retry

**P4.3**: Retry delays respect server guidance
- Rate limit retries use server-suggested delay when available
- Otherwise exponential backoff: base_delay * 2^(attempt - 1)

### 5. Tool Execution Properties

**P5.1**: Every tool call receives exactly one output
- Successful calls get execution results
- Aborted calls get synthetic abort output
- Invalid calls get error output

**P5.2**: Tool calls execute sequentially when `parallel_tool_calls: false`
- Model should emit one call at a time
- Each call completes before next begins

### 6. Event Delivery Properties

**P6.1**: UI updates are delivered in order with minimal delay
- Items staged with small delay for smooth rendering
- Generation tracking prevents stale event delivery
- Duplicate items filtered by ID

**P6.2**: Conversation turns continue until no new tool calls
- Loop continues while model emits tool calls
- Terminates when model produces no new calls
- Each iteration maintains proper context

## Important Ambiguities

### A1. Partial Side Effects
**Ambiguity**: What happens to side effects from partially executed tool calls that are aborted?
- Spec defines abort output format but not cleanup responsibility
- External state changes may persist after abort

### A2. Storage Mode Consistency
**Ambiguity**: Behavior undefined if `disableResponseStorage` changes between runs on same instance
- Transcript management assumes consistent mode
- Mode switch could cause context loss or duplication

### A3. Parallel Tool Call Handling
**Ambiguity**: Behavior unspecified if model violates `parallel_tool_calls: false`
- Spec requires sequential execution
- No defined handling if model sends multiple calls

### A4. Memory Growth
**Ambiguity**: No bound on transcript size when storage disabled
- Transcript grows indefinitely
- No pruning mechanism specified
- Could cause memory issues in long conversations

## Testing Implications

The specification enables testing of:

1. **Lifecycle transitions**: Verify termination is permanent and cancellation is reversible
2. **Network resilience**: Validate retry logic for all transient error types
3. **State consistency**: Ensure both storage modes maintain correct context
4. **Tool execution**: Confirm all calls receive appropriate outputs
5. **Concurrency**: Verify single execution and generation tracking
6. **Error handling**: Check proper categorization and user notification

## Notes on Implementation Independence

This specification describes observable behavior, not implementation details. The following are explicitly NOT part of the specification:

- Private field names and internal state representation
- Specific timeout values and retry counts (these could be configurable)
- UI staging delay duration
- Internal deduplication mechanism details
- Specific error message text
- OpenAI SDK usage patterns
- Internal helper method organization