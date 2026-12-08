---
"@upstash/context7-admin-mcp": patch
---

Remove the retired Docs7 agents (Build Fix, PR Review, Code Watch and Example Check): docs7_update_site no longer takes `build_fix_schedule`, `example_check_schedule`, `pull_request_review` or `code_watch`, the `docs7_manage_example_check` tool is gone, the site lists and docs7_get_site drop their settings, and agent usage and docs7_get_agent_runs cover the Context7 Agent only.
