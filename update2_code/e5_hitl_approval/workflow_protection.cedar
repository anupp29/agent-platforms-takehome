// E5 Soft-Deny Addition for agent/policies/soft_deny.cedar:
// Gate edits or shell writes to CI/CD workflow definitions with mandatory single-use
// cryptographic digest binding (cannot be widened to all_session / write_path:*).

@tier("soft")
@rule_id("write_ci_workflow")
@approval_timeout_s("600")
@severity("high")
@category("ci_supply_chain")
forbid (principal, action == Agent::Action::"write_file", resource)
when { context.file_path like ".github/workflows/*"
    || context.file_path like "*/.github/workflows/*"
    || context.file_path == ".gitlab-ci.yml" };

@tier("soft")
@rule_id("bash_modify_ci_workflow")
@approval_timeout_s("600")
@severity("high")
@category("ci_supply_chain")
forbid (principal, action == Agent::Action::"execute_bash", resource)
when { context.command like "*.github/workflows/*"
    || context.command like "*.gitlab-ci.yml*" };
