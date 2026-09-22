# declared-surface-is-wired Specification

## Purpose
Defines when a field the plugin declares or produces counts as wired, and how a behaviour that
exists in both source and compiled form must be prevented from having two different answers.

## Requirements

### Requirement: A Produced Value MUST Have A Consumer Or Be Removed

A value the plugin carries across its boundary MUST either be read by something or not be
carried. A value that is produced and never consumed presents itself as a working feature to
anyone reading the code, and costs maintenance on every change that touches its path.

#### Scenario: A field is preserved but nothing reads it

- **GIVEN** a field the boundary layer preserves
- **WHEN** a repository-wide search finds no consumer
- **THEN** either a consumer MUST be wired, or the field MUST be removed
- **AND** it MUST NOT be left in place with the disposition undecided

#### Scenario: Removal would change the external contract

- **GIVEN** a produced field that is visible to an external consumer of the protocol
- **WHEN** removal is considered
- **THEN** the effect on that consumer MUST be established before removal
- **AND** the decision MUST be recorded rather than inferred from the absence of an internal
  caller

### Requirement: A Declared Field MUST Be Populated Or Not Declared

A field the protocol type declares MUST be populated by the adapter, or removed from the
declaration. A declared-but-never-filled field tells every reader of the type signature that the
data arrives, so callers write code that silently never runs.

#### Scenario: A wire type declares a field the adapter never sets

- **GIVEN** a field present in the protocol type
- **WHEN** no adapter populates it
- **THEN** either the adapter MUST populate it, or the declaration MUST be removed

#### Scenario: Both ends of the protocol are involved

- **GIVEN** a field whose counterpart exists on the other side of the protocol
- **WHEN** either side changes
- **THEN** both sides MUST change together
- **AND** an end-to-end exchange MUST be exercised, because green unit suites on each side
  independently do not prove the contract matches

### Requirement: One Behaviour MUST NOT Have Two Divergent Implementations

Where the same behaviour exists in both a source file and a compiled artifact, the two MUST NOT
be able to hold different logic. When they diverge, which behaviour runs depends on how the
package was loaded, which is not a property any caller can reason about.

#### Scenario: A compiled artifact has drifted from its source

- **GIVEN** a behaviour implemented in both a source file and its compiled output
- **WHEN** the two differ
- **THEN** the divergence MUST be eliminated
- **AND** the mechanism that allowed it MUST be addressed, not only this instance

#### Scenario: A compiled artifact is committed to the repository

- **GIVEN** compiled output tracked alongside its source
- **WHEN** the source changes
- **THEN** either the artifact MUST be regenerated as part of that change, or it MUST NOT be
  tracked at all

#### Scenario: A duplication is intentional

- **GIVEN** a duplicated implementation that exists on purpose, such as a mirror of a wire
  contract
- **WHEN** convergence work is carried out
- **THEN** it MUST be left in place
- **AND** the reason it is exempt MUST be recorded where the duplication is
