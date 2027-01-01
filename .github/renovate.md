# Dependency updates

Each dependency has one updater, and a person merges every update PR.

| Dependencies                                                            | Updater    | Schedule | Cooldown |
| :---------------------------------------------------------------------- | :--------- | :------- | :------- |
| bun packages and `bun.lock`                                             | Renovate   | Monday   | 21 days  |
| bun and beads in `.mise/config.toml`, `package.json`, and `.sbx/kit`    | Renovate   | Monday   | 21 days  |
| mise in `.sbx/kit`                                                      | Renovate   | Monday   | 21 days  |
| Docker Sandbox CLI in `.mise/config.sbx.toml` and `.mise/mise.sbx.lock` | Renovate   | Daily    | 2 days   |
| GitHub Actions and `actions.lock`                                       | Dependabot | Weekly   | 21 days  |

[renovate.json](renovate.json) sets the rules, and [renovate-global.json](renovate-global.json) limits what Renovate can run.
The [workflow](workflows/renovate.yml) runs daily, but Renovate opens PRs on other days only for the Docker Sandbox CLI.
The Renovate App has no Workflows permission, so Renovate cannot change a workflow file.

## Set up

The run job is skipped until `RENOVATE_ENABLED` is `true`.
Do these steps in this order:

1. Install the existing Renovate GitHub App on `mkobit/canopy`. Do not add permissions to it.
2. Create the `renovate` environment and permit deployments only from `main`.
3. In that environment, add the variable `RENOVATE_APP_CLIENT_ID` and the secret `RENOVATE_APP_PRIVATE_KEY`. Generate a new private key for this repository.
4. Set the repository variable `RENOVATE_ENABLED` to `true`.
5. Run the workflow from `main`.

To pause Renovate, set `RENOVATE_ENABLED` to `false`.
If a run stops because `main` moved, start it again.
