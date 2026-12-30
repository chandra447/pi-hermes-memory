## ADDED Requirements

### Requirement: Direct review prompt ending
A direct review prompt SHALL end with an instruction, placed after the conversation, not to reply to the conversation and to return only the JSON object with the memory operations. A subprocess review prompt SHALL NOT carry this instruction.

#### Scenario: Instruction follows the conversation
- **WHEN** a review runs on the direct transport
- **THEN** the user prompt ends with `--- End of Conversation ---` and the instruction to return only the JSON object, after the last conversation part
