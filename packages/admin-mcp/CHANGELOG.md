# @upstash/context7-admin-mcp

## 0.1.6

### Patch Changes

- 65169f9: Read client names with spaces from the user agent, as the Context7 MCP server does.
- 2c64c49: Let `resolve_library_issue` and `ignore_library_issue` take the `revision` of the listed issue, so a decision covers exactly the reports the issue counted.
- 2208b8e: Add `list_library_issues`, `resolve_library_issue` and `ignore_library_issue` for documentation issues in Improve.
- 935487b: Stop naming the Fix button of Library Owners, which was removed: the Context7 Agent fixes benchmark issues only on a schedule that a site already has.
- 6b7f8d0: Describe the Improve tab in the server instructions and tool descriptions in place of the Gaps tab.

## 0.1.5

### Patch Changes

- ec11df1: Add `get_library_insights`: a library's Library Owners Insights (agent feedback, the doc problems agents report, libraries used together, products named in the same request and the topics agents look up), with the part of each list the teamspace's plan shows.

## 0.1.4

### Patch Changes

- 028594b: Remove the Context7 Agent schedule (`improve_schedule`) from docs7_update_site and the site lists: the Context7 Agent now runs only when an owner presses Fix in Library Owners.
- 9a60e3e: Remove the retired Docs7 agents (Build Fix, PR Review, Code Watch and Example Check): docs7_update_site no longer takes `build_fix_schedule`, `example_check_schedule`, `pull_request_review` or `code_watch`, the `docs7_manage_example_check` tool is gone, the site lists and docs7_get_site drop their settings, and agent usage and docs7_get_agent_runs cover the Context7 Agent only.

## 0.1.3

### Patch Changes

- e78d1e4: The console's library benchmark shows the weakest grading criteria instead of the lowest-scoring questions, which the management API no longer returns: they are Context7 users' queries. `get_library_benchmarks` and `get_library_suggestions` describe what they now return. With `order: "newest"`, `get_library_benchmarks` now sorts the graded answers by date itself, and the server instructions and the console's prompts no longer mention failed questions.

## 0.1.2

### Patch Changes

- 42da8fc: Stop logging a refused `subscriptions/listen` as an error. The server allows no subscriptions, so the refusal is expected.

## 0.1.1

### Patch Changes

- 539ac8e: Number the API requests of each tool call (`X-Context7-Tool-Request`), so the admin page counts a tool call once, and log the API status and error code of a failed call. `add_library` explains `alreadyAvailable`, and the `docs7_pro_required` hint says Docs7 Pro is separate from the Context7 Pro plan.
