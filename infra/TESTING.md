# Testing

`npm test` in `infra/` and `cargo test` in `app/` need no AWS access. The
**Check** workflow runs both on every pull request, and **Deploy** runs them
again before it touches AWS.

"Offline" below means an automated test with a fake AWS or a small stand-in for
IAM's rules. Those catch mistakes in this repository. They don't prove how AWS
behaves, so the last column says what to confirm in a real account.

| # | Scenario | Offline | In AWS or GitHub |
|---|---|---|---|
| 1 | First deploy, empty bucket | Yes | Run **Deploy** |
| 2 | Changed binary | Yes | Change the greeting and deploy. Only one file stays in `binaries/` |
| 3 | Identical binary | Yes | Run **Deploy** twice. The file stays |
| 4 | Rust build fails | Job order | Automatic: the deploy job needs the build job |
| 5 | Artifact transfer fails | Step order | Automatic: a failed step stops the job |
| 6 | Artifact checksum differs | Step order | Automatic, as above |
| 7 | S3 upload fails | Step order | Automatic, as above |
| 8 | S3 file differs from the build | Yes | - |
| 9 | CloudFormation deploy fails | Step order | See 10 |
| 10 | CloudFormation rolls back | Yes | Merge a change that makes the app exit at start, then revert it |
| 11 | Health check fails | Yes | See 10 |
| 12 | Live site returns the wrong commit | Step order, record | - |
| 13 | Deploy works, cleanup fails | Yes | Remove `s3:DeleteObject` from the role for one deploy |
| 14 | Cleanup is interrupted | Yes | Put the permission back and deploy again |
| 15 | Record missing or malformed | Yes | - |
| 16 | Spot replacement | User data, permissions | Terminate the instance. A new one must become healthy |
| 17 | Spot replacement after months | No expiry rules | As 16. Age makes no difference |
| 18 | Teardown with the app running | Stack name, permissions | Run **Destroy**. The setup stack must remain |
| 19 | Teardown with nothing deployed | - | Run **Destroy** again. It must pass |
| 20 | Deploy after a teardown | Yes | Run **Deploy** |
| 21 | Deploy overlaps a teardown | Settings only | Start **Destroy**, then **Deploy**. The second waits |
| 22 | Changing unrelated AWS resources | Yes | IAM policy simulator |
| 23 | More than one instance per group | Yes | IAM policy simulator |
| 24 | Deleting unrelated S3 objects | Yes | IAM policy simulator |

## Added after the second review

| Scenario | Offline | In AWS |
|---|---|---|
| Tag a new group, or an owned one | Yes | The first deploy. Its group must have the `app` tag |
| Claim, change or delete another app's group | Yes | IAM policy simulator |
| Claim an untagged group | Yes, with one [known limit](../iam/README.md#what-iam-cant-enforce-here) | - |
| Change or remove the `app` tag | Yes | IAM policy simulator |
| Shrink a group to zero | Yes | **Destroy**. The most important one to watch |
| Change the template, subnet or instance type while shrinking | Yes | IAM policy simulator |
| Use a Classic Load Balancer or another target group | Yes | IAM policy simulator |
| Two groups of one instance during a deploy | Yes | Deploy a change, and watch the groups |
| Healthy target is a different instance, or there are several | Yes | - |
| Old target is still draining | Yes | Deploy a change |
| Instance or target ID is missing or invalid | Yes | - |
| Target takes time to become healthy, or never does | Yes | The first deploy |
| Spot replaces the instance during or after the check | Yes | Terminate the instance while the job waits |

## After the first setup

Try these in order: 1, 3, 2, 16, 21, 18, 19, 20. Watch 18 closely, because
deleting the auto scaling group is the step most likely to need another
permission. The next morning, check that the nightly run happened.
