# my-test-app

A small Rust "hello world" web app, to be hosted on an ARM EC2 spot instance
behind an Application Load Balancer. Infrastructure will be defined with the
AWS CDK in TypeScript.

## Workflow

1. Commit to a branch.
2. Open a pull request against `main`.
3. Merge the pull request. The merge triggers the GitHub Actions build.

Direct pushes to `main` are blocked.
