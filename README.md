# my-test-app

A small Rust "hello world" web app, hosted on an ARM EC2 spot instance behind an
Application Load Balancer. Infrastructure is defined with the AWS CDK in
TypeScript.

It is a demo, so it is meant to be started and destroyed on demand.

- `app/`: the Rust web app
- `infra/`: the CDK stack
- `iam/`: one-time AWS setup and permissions. [Start here](iam/README.md).

## How a deploy works

```mermaid
flowchart TD
  subgraph GitHub Actions
    check["Check job<br/>no AWS access"] -->|"tests passed"| deploy["Deploy job"]
    build["Build job<br/>no AWS access"] -->|"binary and checksum<br/>(temporary artifact)"| deploy
  end
  deploy -->|"signs in with OIDC"| role["GitHub role"]
  role -->|"CDK uploads the binary"| s3[("S3 bucket")]
  role -->|"CDK updates the stack"| cfn["CloudFormation<br/>with its own role"]
  cfn --> alb["Load balancer"]
  cfn --> asg["Auto Scaling group<br/>one Spot instance"]
  s3 -->|"instance downloads<br/>and checks the binary"| asg
  alb --> asg
  deploy -.->|"after every check passes,<br/>deletes the old binary"| s3
  night["Destroy workflow<br/>midnight, New York"] -->|"deletes the stack"| cfn
```

1. Commit to a branch and open a pull request. The **Check** workflow tests it
   without any AWS access.
2. Merge it. If the `DEPLOY_ON_MERGE` variable is `true`, the **Deploy**
   workflow deploys it to https://hello.vmtrooper.com. You can also run
   **Deploy** from the Actions tab at any time.
3. The **check job** runs the same tests as the pull request, while the **build
   job** compiles the app. Both run third-party code, so they can't sign in to
   AWS. If either fails, the deploy stops here.
4. The **deploy job** checks the binary's SHA-256 checksum. CDK uploads that
   exact file to S3 and updates the stack.
5. The job checks the file in S3 and waits for the new instance. The load
   balancer's healthy target must be that exact instance, so a leftover from an
   earlier deploy can't pass the check. The live site must then return the commit
   that was deployed.

Every deployed commit gets a new instance in a new auto scaling group. The old
one is removed after the new one is healthy. If the new one fails,
CloudFormation keeps the old one.

## Nightly teardown

The **Destroy** workflow removes the app every night at midnight, New York time.
You can also run it from the Actions tab. If nothing is deployed, it succeeds and
changes nothing.

It keeps the setup stack: the roles, certificate, bucket and deployment record.
The next deploy needs no setup.

- Deploy and Destroy wait for each other. A deploy that is queued behind the
  teardown runs after it, and stays up until the next night.
- GitHub can start scheduled runs late, and may drop some when it is busy. In a
  public repository, it also
  [disables schedules after 60 days without activity](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows).
  If you are done with the demo, run **Destroy** and check that it passed.

## Which binaries are kept

| Folder in the bucket | Contents |
|---|---|
| `binaries/` | The app, named by CDK from its contents |
| `templates/` | CloudFormation templates |
| `deployment-metadata/current.json` | The last good binary, and any waiting to be deleted |

The old binary is deleted only after the new one passes every check. The instance
is checked again just before that, in case Spot replaced it. If anything fails
first, both are kept. The record is in S3, so it survives the teardown.

**Nothing expires by age.** AWS can replace a Spot instance at any time, and the
new one downloads the same binary. An expiry rule could delete it while the app
is still running.

## When something fails

- **The deploy failed.** Fix the cause and deploy again. The old binary is still
  there, and the failed one is deleted after the next good deploy.
- **"The deploy succeeded and is live, but cleanup did not finish".** The next
  deploy tries again. To retry now, re-run the failed job.
- **"The deployment changed after it was verified".** Spot probably replaced the
  instance. Nothing was deleted. The next deploy cleans up.
- **"deployment-metadata/current.json is malformed".** The deploy continues with
  a new record. It lists the binaries it no longer recognizes and keeps them.
  Delete those by hand, after checking that none is the current one.
- **The teardown failed.** The app may still be costing money. Open the
  `my-test-app` stack in CloudFormation to see why, then run **Destroy** again.

## Remaining risks

- CDK and its npm packages run in the deploy job, with AWS access. The lockfile
  and `--ignore-scripts` reduce that risk, but a compromised package could still
  use the GitHub role's permissions.
- Anyone who can change `main` can deploy. Protect the branch.
- The checksum shows that the file didn't change after the build. It can't show
  that the source code or its dependencies are safe.

[iam/README.md](iam/README.md) covers the AWS permissions and their limits.
[infra/TESTING.md](infra/TESTING.md) lists what is tested, and what to try after
the first deploy.
