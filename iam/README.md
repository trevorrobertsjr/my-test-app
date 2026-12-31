# One-time AWS setup

Run these steps yourself, with your own AWS credentials. GitHub Actions can't do
them, because they create the role that GitHub Actions signs in with.

This replaces `cdk bootstrap` for this app. The standard bootstrap gives the
deploy role access to every CloudFormation stack in the account, including your
other CDK apps. [setup.yaml](setup.yaml) creates roles that reach only this one.

It needs the GitHub OIDC provider (`token.actions.githubusercontent.com`) that
your account already uses for GitHub Actions.

1. Create the roles, certificate and asset bucket. From the repository root:

   ```sh
   aws cloudformation deploy \
     --region us-east-1 \
     --stack-name my-test-app-setup \
     --template-file iam/setup.yaml \
     --capabilities CAPABILITY_NAMED_IAM \
     --parameter-overrides HostedZoneId=YOUR_HOSTED_ZONE_ID
   ```

   It waits for the certificate to be validated through DNS.

2. Get the new role's ARN:

   ```sh
   aws cloudformation describe-stacks \
     --region us-east-1 \
     --stack-name my-test-app-setup \
     --query 'Stacks[0].Outputs[0].OutputValue' --output text
   ```

3. In GitHub, under Settings > Secrets and variables > Actions, save it as a
   **secret** named `AWS_DEPLOY_ROLE_ARN`.

4. When you want merges to deploy, add a **variable** named `DEPLOY_ON_MERGE`
   with the value `true`. Without it, merges don't touch AWS.

To change permissions later, edit `setup.yaml` and run step 1 again.

## Roles

| Role | Used by | Can do |
|---|---|---|
| `my-test-app-github` | Workflows on `main` in this repository | Upload the app, and deploy or delete the `my-test-app` stack |
| `my-test-app-cloudformation` | CloudFormation | Manage this app's load balancer, instance group, security groups and one DNS record |
| `my-test-app-instance` | The EC2 instance | Download the app, and accept Session Manager connections |

None of them can create or change IAM policies. A few read-only and
create-time actions are account-wide where AWS offers no narrower control.

## Removing everything

Run the **Destroy** workflow first. Then empty the
`my-test-app-assets-ACCOUNT_ID-us-east-1` bucket and delete the
`my-test-app-setup` stack. The certificate's validation record may remain in
Route 53, and you can delete it by hand.
