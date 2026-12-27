// The agent roles on the desk, in one place. The desk runs on VM 102 and
// can't read the agent files in .claude/agents/ on the agent VM, and no event
// lists them, so a new subagent role is one line here: the event ingest, the
// map, the flow and the role count all follow this list.
//
// `id` is the subagent's name, as in its file in .claude/agents/ and in the
// `agentType` of the agent events; `busy` is its status while it works and
// `started` its line in `recent` when it starts.
export const SUBAGENT_ROLES = [
  { id: 'worker', name: 'Worker', side: 'right', busy: 'working', started: 'started working' },
  { id: 'reviewer', name: 'Reviewer', side: 'left', busy: 'reviewing', started: 'started reviewing' },
  { id: 'security-officer', name: 'Security officer', side: 'left', busy: 'checking security', started: 'started a security check' },
  { id: 'platform-optimizer', name: 'Platform optimizer', side: 'right', busy: 'looking over the factory', started: 'started a round' }
]

// The flow from left to right, as agent ids: Sebastiaan, the Secretary, its
// subagents, the builder.
export const FLOW = ['me', 'assistant', ...SUBAGENT_ROLES.map((r) => r.id), 'builder']

// "Agent roles": everyone in the flow except Sebastiaan.
export const AGENT_ROLE_COUNT = FLOW.length - 1
