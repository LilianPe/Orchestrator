const PAGE = 'pageInfo { hasNextPage endCursor }';
/** An issue's relations where it is the related one (ORC-363): « blocked by » is a `blocks` relation of the blocker. */
const INVERSE_RELATIONS = `nodes { type issue { identifier trashed state { name type } } } ${PAGE}`;
// A first page of 10 labels and 10 relations: the list of delegated tickets reads 100 issues a page, under Linear's cost bound;
// the rest are read by `issueLabels` and `issueRelations`, for the few issues that have more.
// Every list names its page: Linear counts 50 for one that does not, and refuses a query over 10,000 points (ORC-535).
const ISSUE_FIELDS = `id identifier title description url priority createdAt updatedAt trashed
  state { id name type } labels(first: 10) { nodes { id name parent { id } } ${PAGE} } inverseRelations(first: 10) { ${INVERSE_RELATIONS} }
  delegate { id } team { id key }`;

/** A ticket as the replay reads it (ORC-376): its text, its creation and its comments, dated. */
const dated = (comments: number) => `identifier title description createdAt comments(first: ${comments}) { nodes { body createdAt } }`;

export const Q = {
  /** With its creator (ORC-197), read for one issue only: the list of delegated tickets stays under Linear's cost bound. */
  issue: `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} creator { id name url } assignee { name } } }`,
  /**
   * The documents linked to an issue (ORC-508), a page at a time. Apart from `ISSUE_FIELDS`: read for one ticket, when a run
   * needs them, so the list of delegated tickets stays under Linear's cost bound and a refusal fails no other read of the ticket.
   */
  issueDocuments: `query IssueDocuments($id: String!, $after: String) { issue(id: $id) { documents(first: 50, after: $after) {
    nodes { title content createdAt trashed creator { id } } ${PAGE} } } }`,
  /** An issue's comments, a page at a time (ORC-541): read for one ticket, when a question is asked about it. */
  issueComments: `query IssueComments($id: String!, $after: String) { issue(id: $id) { comments(first: 100, after: $after) {
    nodes { body createdAt user { name } botActor { name } externalUser { name } } ${PAGE} } } }`,
  /** The URLs linked to an issue, a page at a time (ORC-541): Linear's GitHub integration links the PRs. */
  issueLinks: `query IssueLinks($id: String!, $after: String) { issue(id: $id) { attachments(first: 50, after: $after) { nodes { url createdAt } ${PAGE} } } }`,
  /**
   * An issue's thread and its related issues with theirs, both ways (ORC-376), each dated: what the replay of a closed ticket reads.
   * First pages only, under Linear's cost bound: 100 comments of the issue, 25 relations each way, 25 comments of each related one.
   */
  issueHistory: `query IssueHistory($id: String!) { issue(id: $id) { ${dated(100)} trashed
    relations(first: 25) { nodes { relatedIssue { ${dated(25)} } } } inverseRelations(first: 25) { nodes { issue { ${dated(25)} } } } } }`,
  /** An issue's labels past the page `ISSUE_FIELDS` read (ORC-347). */
  issueLabels: `query IssueLabels($id: String!, $after: String) { issue(id: $id) { labels(first: 250, after: $after) { nodes { id name parent { id } } ${PAGE} } } }`,
  /** An issue's relations past the page `ISSUE_FIELDS` read (ORC-363). */
  issueRelations: `query IssueRelations($id: String!, $after: String) { issue(id: $id) { inverseRelations(first: 250, after: $after) { ${INVERSE_RELATIONS} } } }`,
  /** The lists below are read a page at a time, every page (ORC-347): `allNodes`. */
  delegated: `query Delegated($teamKey: String!, $appUserId: ID!, $after: String) {
    issues(first: 100, after: $after, filter: { team: { key: { eq: $teamKey } }, delegate: { id: { eq: $appUserId } },
      state: { type: { nin: ["completed", "canceled"] } } }) { nodes { ${ISSUE_FIELDS} } ${PAGE} } }`,
  /**
   * The team's issues completed in `[since, until)` (ORC-230), with their start and the URLs attached to them (Linear's
   * GitHub integration attaches the PRs): what `factory baseline` reads of the 90 days before the factory. Archived ones
   * included: Linear archives a closed issue after the team's delay, and the baseline's period may be past it.
   * 25 links an issue: at 50, the 100 issues of a page pass Linear's 10,000 points (ORC-535).
   */
  completed: `query Completed($teamKey: String!, $since: DateTimeOrDuration!, $until: DateTimeOrDuration!, $after: String) {
    issues(first: 100, after: $after, includeArchived: true, filter: { team: { key: { eq: $teamKey } }, completedAt: { gte: $since, lt: $until } }) { nodes {
      identifier startedAt completedAt trashed attachments(first: 25) { nodes { url } ${PAGE} } } ${PAGE} } }`,
  teamStates: `query TeamStates($teamKey: String!, $after: String) {
    workflowStates(first: 250, after: $after, filter: { team: { key: { eq: $teamKey } } }) { nodes { id name type position } ${PAGE} } }`,
  teamLabels: `query TeamLabels($teamKey: String!, $after: String) {
    issueLabels(first: 250, after: $after, filter: { team: { key: { eq: $teamKey } } }) { nodes { id name parent { id } } ${PAGE} } }`,
  /** A team and the teams above it (ORC-519): Linear nests five levels of them. */
  teamLineage: `query TeamLineage($key: String!) { teams(first: 1, filter: { key: { eq: $key } }) { nodes { key parent { key parent { key parent { key parent { key } } } } } } }`,
  /** The labels a ticket of the team can carry (ORC-519): its own, its parent teams' and the workspace's, which belong to no team. */
  teamLabelNames: `query TeamLabelNames($teamKeys: [String!]!, $after: String) {
    issueLabels(first: 250, after: $after, filter: { or: [{ team: { key: { in: $teamKeys } } }, { team: { null: true } }] }) { nodes { name isGroup } ${PAGE} } }`,
  team: `query Team($key: String!) { teams(first: 1, filter: { key: { eq: $key } }) { nodes { id key name } } }`,
  /** The members of a team (ORC-186), a page at a time; `active` is false for a deactivated user. */
  teamMembers: `query TeamMembers($key: String!, $after: String) { teams(first: 1, filter: { key: { eq: $key } }) { nodes {
    members(first: 250, after: $after) { nodes { id active } ${PAGE} } } } }`,
  viewer: `query Viewer { viewer { id name } organization { id name } }`,
  /** A team's issues alone (ORC-349): the factory's token reads the whole workspace. */
  search: `query Search($term: String!, $teamKey: String!) { searchIssues(term: $term, first: 10, filter: { team: { key: { eq: $teamKey } } }) { nodes { identifier title url state { name } } } }`,
  issueUpdate: `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { updatedAt } } }`,
  commentCreate: `mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
  /** The ticket's comment of an effect (ORC-162): by the id it was created with, or by the marker of one written before ORC-542. */
  effectComment: `query EffectComment($issueId: ID!, $id: ID!, $marker: String!) {
    comments(first: 1, filter: { issue: { id: { eq: $issueId } }, or: [{ id: { eq: $id } }, { body: { contains: $marker } }] }) { nodes { id } } }`,
  /** The session's activity of an effect (ORC-162): an activity has no body filter, only its id. */
  effectActivity: `query EffectActivity($sessionId: String!, $id: ID!) {
    agentSession(id: $sessionId) { activities(first: 1, filter: { id: { eq: $id } }) { nodes { id } } } }`,
  /** A document linked to the ticket (ORC-382), written under the effect's id. */
  documentCreate: `mutation DocumentCreate($input: DocumentCreateInput!) { documentCreate(input: $input) { success document { id url } } }`,
  /** The ticket's document of an effect (ORC-382), by the id it was created with. */
  effectDocument: `query EffectDocument($id: ID!) { documents(first: 1, filter: { id: { eq: $id } }) { nodes { id url } } }`,
  reactionCreate: `mutation ReactionCreate($input: ReactionCreateInput!) { reactionCreate(input: $input) { success } }`,
  /** The comment's reactions (ORC-380): the effect's is found by the id it was created with. */
  effectReaction: `query EffectReaction($commentId: String!) { comment(id: $commentId) { reactions { id } } }`,
  sessionLinks: `query SessionLinks($id: String!) { agentSession(id: $id) { externalLinks { url } } }`,
  activityCreate: `mutation ActivityCreate($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }`,
  sessionUpdate: `mutation SessionUpdate($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }`,
  sessionOnIssue: `mutation SessionOnIssue($input: AgentSessionCreateOnIssue!) { agentSessionCreateOnIssue(input: $input) { success agentSession { id } } }`,
  stateCreate: `mutation StateCreate($input: WorkflowStateCreateInput!) { workflowStateCreate(input: $input) { success workflowState { id name } } }`,
  labelCreate: `mutation LabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id name } } }`,
} as const;
