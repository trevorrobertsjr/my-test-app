# One-time AWS setup

Run these steps yourself, with your own AWS credentials. GitHub Actions can't do
them, because they create the role that GitHub Actions signs in with.

This replaces `cdk bootstrap` for this app. The standard bootstrap gives the
deploy role access to every CloudFormation stack in the account, including your
other CDK apps. [setup.yaml](setup.yaml) creates roles that reach only this one.

It needs the GitHub OIDC provider (`token.actions.githubusercontent.com`) that
your account already uses for GitHub Actions.

## Steps

1. Find the public Route 53 zone for `hello.vmtrooper.com`, the default VPC and
   its subnets. These commands assume `vmtrooper.com` is the zone serving the
   record. If you delegated the subdomain to a separate public zone, use that
   zone's name instead. Keep the trailing dot in the query.

   ```sh
   ZONE_IDS=$(aws route53 list-hosted-zones --output text \
     --query 'HostedZones[?Name == `"vmtrooper.com."` && Config.PrivateZone == `false`].Id')
   HOSTED_ZONE_ID=${ZONE_IDS#/hostedzone/}
   case "$HOSTED_ZONE_ID" in
     ''|*[[:space:]]*|*/*)
       unset HOSTED_ZONE_ID
       echo "Expected one public zone. Check the AWS profile and Route 53 delegation." >&2
       ;;
   esac

   VPC_ID=$(aws ec2 describe-vpcs --region us-east-1 \
     --filters Name=is-default,Values=true \
     --query 'Vpcs[0].VpcId' --output text)
   SUBNET_IDS=$(aws ec2 describe-subnets --region us-east-1 \
     --filters Name=vpc-id,Values=$VPC_ID \
     --query 'Subnets[].SubnetId' --output text | tr '\t' ',')
   echo "${HOSTED_ZONE_ID:?Select the public hosted zone first} $VPC_ID $SUBNET_IDS"
   ```

   If several public zones match, compare their name servers with the domain's
   delegation. Set `HOSTED_ZONE_ID` to the matching zone ID without the
   `/hostedzone/` prefix. For a failed first attempt, see [Retrying setup](#retrying-setup).

2. Create the roles, certificate and asset bucket. Run this in the same shell
   from the repository root.

   ```sh
   aws cloudformation deploy \
     --region us-east-1 \
     --stack-name my-test-app-setup \
     --template-file iam/setup.yaml \
     --capabilities CAPABILITY_NAMED_IAM \
     --parameter-overrides \
       "HostedZoneId=${HOSTED_ZONE_ID:?Run step 1 first}" \
       "VpcId=${VPC_ID:?Run step 1 first}" \
       "SubnetIds=${SUBNET_IDS:?Run step 1 first}"
   ```

   It waits for the certificate to be validated through DNS.

3. Get the new role's ARN:

   ```sh
   aws cloudformation describe-stacks \
     --region us-east-1 \
     --stack-name my-test-app-setup \
     --query 'Stacks[0].Outputs[0].OutputValue' --output text
   ```

4. In GitHub, under Settings > Secrets and variables > Actions, save it as a
   **secret** named `AWS_DEPLOY_ROLE_ARN`.

5. When you want merges to deploy, add a **variable** named `DEPLOY_ON_MERGE`
   with the value `true`. Without it, merges don't touch AWS.

To change permissions later, edit `setup.yaml` and repeat steps 1 and 2. Do the
same if you add a subnet to the default VPC.

| Parameter | Value |
|---|---|
| `HostedZoneId` | The Route 53 zone that contains the domain |
| `VpcId` | The default VPC. The app can't use any other |
| `SubnetIds` | The subnets instances may launch in |
| `DomainName` | Optional. Defaults to `hello.vmtrooper.com` |
| `GitHubSubject` | Optional. The repository and branch that may deploy |

If you copy this project, also change the names at the top of
`infra/lib/app-stack.ts`.

## Retrying setup

If the first creation of `my-test-app-setup` failed parameter validation and
reached `ROLLBACK_COMPLETE`, delete the failed stack before retrying. This
command selects only that status and deletes by stack ID. It skips a working
stack or one in `UPDATE_ROLLBACK_COMPLETE`.

```sh
FAILED_STACK_ID=$(aws cloudformation describe-stacks --region us-east-1 \
  --stack-name my-test-app-setup \
  --query "Stacks[?StackStatus == 'ROLLBACK_COMPLETE'].StackId" --output text)
case "$FAILED_STACK_ID" in
  arn:aws:cloudformation:us-east-1:*:stack/my-test-app-setup/*)
    aws cloudformation delete-stack --region us-east-1 --stack-name "$FAILED_STACK_ID" &&
    aws cloudformation wait stack-delete-complete --region us-east-1 --stack-name "$FAILED_STACK_ID"
    ;;
esac
```

After deletion finishes, repeat steps 1 and 2 with the corrected values.

## Roles

| Role | Used by | Can do |
|---|---|---|
| `my-test-app-github` | The deploy and destroy jobs, on `main` only | Deploy or delete the `my-test-app` stack, upload to `binaries/` and `templates/`, delete from `binaries/`, and update one deployment record |
| `my-test-app-cloudformation` | CloudFormation | Manage this app's load balancer, instance group, security groups and one DNS record |
| `my-test-app-instance` | The EC2 instance | Download from `binaries/`, and accept Session Manager connections |

None of them can create or change IAM policies.

## What the CloudFormation role is limited to

- **Instances:** `t9g.nano`, with IMDSv2, from an AMI that Amazon publishes, in
  the subnets you chose.
- **Auto Scaling groups:** named `my-test-app-*`, with at most one instance each,
  a numbered launch template version, and this app's target group. Classic Load
  Balancers are blocked. A deploy briefly has two groups, so the limit is per
  group.
- **Changing a group:** only if it already has the tag `app=my-test-app`. That
  tag can't be changed or removed. A group may shrink to zero without naming a
  template, but can't switch to `$Latest`, another subnet or another instance
  type while doing so.
- **Security groups and launch templates:** only those created with the tag
  `app=my-test-app`. The role can't tag existing resources to gain control of
  them, or change or remove that tag from its own EC2 resources.
- **Load balancer:** only the one named `my-test-app`, and its target group.
- **DNS:** only the `A` record for the app's domain.
- **Region:** `us-east-1`, apart from IAM and Route 53, which are global.

Launch template versions must be numbered because
[Auto Scaling checks permissions only when a group is created or updated](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-launch-template-permissions.html).
With `$Latest`, someone could change the template afterwards and skip the check.

## What IAM can't enforce here

- **Reads are account-wide.** AWS has no narrower control for most `Describe`
  actions, so they are limited by action and region. The GitHub role can
  therefore read the user data of every launch template in the region.
- **Amazon Linux 2023 only.** IAM can require an Amazon-owned AMI, but can't
  match an AMI by name. The stack chooses the Amazon Linux 2023 ARM64 image.
- **Instance type overrides.** AWS says a group can bypass the instance type
  limit by using attribute-based instance selection. It would still be limited
  to one instance.
- **Spot only.** AWS doesn't document which purchase type Auto Scaling reports
  in its permission check, so requiring Spot there could block deploys. The
  stack sets Spot, and a test checks it.
- **Launching outside Auto Scaling.** The role needs `ec2:RunInstances` for
  Auto Scaling's check. AWS documents no reliable way to tell the two apart. A
  direct launch would face the same instance, network and AMI limits.
- **Tagging a new group.** Creating a tagged group
  [also needs `CreateOrUpdateTags`](https://docs.aws.amazon.com/service-authorization/latest/reference/list_autoscaling.html),
  and IAM can't tell a new group from an existing one with no `app` tag. So the
  role could claim an untagged group, but only one named
  `my-test-app-GroupASG…`, which is what CloudFormation calls this stack's group.
  It can never claim a group that has a different `app` tag.
- **Other settings while shrinking a group.** IAM has no condition for settings
  such as health checks or cooldowns, so they could change in the same request.
- **The number of groups.** IAM can limit a group's size, but not how many exist.
- **Which target group a listener uses.** IAM checks the listener and load
  balancer, not the listener's target.
- **Security group rules.** IAM can't check their contents. A test checks that
  only the load balancer can reach the app.

If a deploy fails with `AccessDenied`, the CloudFormation event names the missing
action. Add it to the narrowest matching statement in `setup.yaml`.

Two rules depend on behavior that AWS doesn't document, so watch them on the
first deploy and teardown:

- `TagNewGroup` expects a new group to have no `app` tag yet, or the right one.
- `EmptyGroup` expects a request that names no launch template to leave
  `autoscaling:LaunchTemplateVersionSpecified` out. If AWS sends `false`
  instead, the teardown fails. In that case, delete the group yourself, then run
  **Destroy** again.

## Removing everything

1. Run the **Destroy** workflow and wait for it to finish.
2. Disable the **Destroy** workflow in the Actions tab, so it stops running at
   night.
3. Empty the `my-test-app-assets-ACCOUNT_ID-us-east-1` bucket.
4. Delete the `my-test-app-setup` stack.
5. Optionally, delete the certificate's validation record from Route 53, in case
   it is still there.
6. Delete the `AWS_DEPLOY_ROLE_ARN` secret in GitHub.
