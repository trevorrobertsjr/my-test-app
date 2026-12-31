# my-test-app

A small Rust "hello world" web app, hosted on an ARM EC2 spot instance behind an
Application Load Balancer. Infrastructure is defined with the AWS CDK in
TypeScript.

It is a demo, so it is meant to be started and destroyed on demand.

- `app/`: the Rust web app
- `infra/`: the CDK stack
- `iam/`: one-time AWS setup and permissions. [Start here](iam/README.md).

## Workflow

1. Commit to a branch and open a pull request. The **Check** workflow tests it
   without any AWS access.
2. Merge it. If the `DEPLOY_ON_MERGE` variable is `true`, the **Deploy**
   workflow builds the app and deploys it to https://hello.vmtrooper.com.
3. Run **Deploy** or **Destroy** from the Actions tab at any time.

Every deployed commit gets a new instance in a new auto scaling group. The old
one is removed after the new one is healthy. Deploying the same commit again
changes nothing, unless AWS has released a newer Amazon Linux image.
