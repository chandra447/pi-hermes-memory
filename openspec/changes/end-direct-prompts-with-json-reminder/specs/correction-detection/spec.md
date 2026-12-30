## ADDED Requirements

### Requirement: Direct correction prompt ending
A direct correction prompt SHALL end with an instruction, placed after the conversation, not to reply to the conversation and to return only the JSON object with the memory operations. A subprocess correction prompt SHALL NOT carry this instruction.

#### Scenario: Instruction follows the conversation
- **WHEN** a correction runs on the direct transport
- **THEN** the user prompt ends with `--- End of Conversation ---` and the instruction to return only the JSON object, after the last conversation part
