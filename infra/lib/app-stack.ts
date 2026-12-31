import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CfnOutput, Duration, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as assets from 'aws-cdk-lib/aws-s3-assets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { BINARY_ASSET_NAME } from './synthesizer.ts';

export const REGION = 'us-east-1';
export const DOMAIN_NAME = 'hello.vmtrooper.com';
export const INSTANCE_TYPE = 't9g.nano';
// These names are also written into the permissions in iam/setup.yaml.
export const STACK_NAME = 'my-test-app';
const APP_PORT = 8080;

export interface AppStackProps extends StackProps {
  /** Statically linked ARM64 Linux binary. */
  readonly binaryPath: string;
  /** Commit being deployed. A new value always produces a new instance. */
  readonly version: string;
}

export class AppStack extends Stack {
  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    if (!/^[\w.-]+$/.test(props.version)) {
      throw new Error(`Invalid version: ${props.version}`);
    }
    // The deploy permissions only allow changes to resources with this tag.
    Tags.of(this).add('app', STACK_NAME);

    const vpc = ec2.Vpc.fromLookup(this, 'Vpc', { isDefault: true });

    const albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc,
      description: 'my-test-app load balancer',
      allowAllOutbound: false,
    });
    const instanceSecurityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'my-test-app instance',
    });

    const binary = new assets.Asset(this, 'Binary', {
      path: props.binaryPath,
      displayName: BINARY_ASSET_NAME,
    });
    // CDK's asset hash is not the file's SHA-256, so calculate that separately.
    const binarySha256 = createHash('sha256').update(readFileSync(props.binaryPath)).digest('hex');

    const launchTemplate = new ec2.LaunchTemplate(this, 'LaunchTemplate', {
      instanceType: new ec2.InstanceType(INSTANCE_TYPE),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
      userData: ec2.UserData.forLinux(),
      securityGroup: instanceSecurityGroup,
      instanceProfile: iam.InstanceProfile.fromInstanceProfileAttributes(this, 'InstanceProfile', {
        instanceProfileArn: `arn:aws:iam::${this.account}:instance-profile/${STACK_NAME}-instance`,
        // Immutable, so CDK can't try to add permissions to it.
        role: iam.Role.fromRoleName(this, 'InstanceRole', `${STACK_NAME}-instance`, { mutable: false }),
      }),
      associatePublicIpAddress: true,
      requireImdsv2: true,
      spotOptions: { requestType: ec2.SpotRequestType.ONE_TIME },
    });

    const group = new autoscaling.AutoScalingGroup(this, 'Group', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      launchTemplate,
      minCapacity: 1,
      maxCapacity: 1,
      healthChecks: autoscaling.HealthChecks.withAdditionalChecks({
        additionalTypes: [autoscaling.AdditionalHealthCheckType.ELB],
        gracePeriod: Duration.minutes(3),
      }),
      signals: autoscaling.Signals.waitForMinCapacity({ timeout: Duration.minutes(10) }),
      // Each change builds a new group with a new instance. The old group is
      // deleted only after the new instance signals that it is healthy.
      updatePolicy: autoscaling.UpdatePolicy.replacingUpdate(),
    });

    const groupLogicalId = this.getLogicalId(group.node.defaultChild as autoscaling.CfnAutoScalingGroup);
    launchTemplate.userData!.addCommands(
      'set -euo pipefail',
      `trap '/opt/aws/bin/cfn-signal -e $? --stack ${this.stackName} --resource ${groupLogicalId} --region ${REGION}' EXIT`,
      `aws s3 cp ${binary.s3ObjectUrl} /usr/local/bin/my-test-app --region ${REGION}`,
      `echo '${binarySha256}  /usr/local/bin/my-test-app' | sha256sum --check`,
      'chmod 755 /usr/local/bin/my-test-app',
      "cat > /etc/systemd/system/my-test-app.service <<'UNIT'",
      '[Unit]',
      'Description=my-test-app',
      '[Service]',
      `Environment=APP_VERSION=${props.version} PORT=${APP_PORT}`,
      'ExecStart=/usr/local/bin/my-test-app',
      'DynamicUser=yes',
      'Restart=always',
      '[Install]',
      'WantedBy=multi-user.target',
      'UNIT',
      'systemctl daemon-reload',
      'systemctl enable --now my-test-app',
      `curl -fsS --retry 30 --retry-delay 1 --retry-connrefused http://localhost:${APP_PORT}/health`,
      '# Let the load balancer see a healthy target before the old instance goes.',
      'sleep 30',
    );

    const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', {
      vpc,
      loadBalancerName: STACK_NAME,
      internetFacing: true,
      securityGroup: albSecurityGroup,
      dropInvalidHeaderFields: true,
    });
    loadBalancer.addRedirect(); // HTTP to HTTPS

    const certificate = acm.Certificate.fromCertificateArn(this, 'Certificate',
      ssm.StringParameter.valueForStringParameter(this, `/${STACK_NAME}/certificate-arn`));
    const https = loadBalancer.addListener('Https', {
      port: 443,
      certificates: [certificate],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
    });
    https.addTargets('App', {
      targetGroupName: STACK_NAME,
      port: APP_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [group],
      deregistrationDelay: Duration.seconds(10),
      healthCheck: {
        path: '/health',
        interval: Duration.seconds(10),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
      },
    });

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: ssm.StringParameter.valueForStringParameter(this, `/${STACK_NAME}/hosted-zone-id`),
      zoneName: DOMAIN_NAME.split('.').slice(1).join('.'),
    });
    new route53.ARecord(this, 'Dns', {
      zone,
      recordName: DOMAIN_NAME,
      target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(loadBalancer)),
    });

    new CfnOutput(this, 'Url', { value: `https://${DOMAIN_NAME}` });
    new CfnOutput(this, 'BinaryObjectKey', { value: binary.s3ObjectKey });
    new CfnOutput(this, 'BinarySha256', { value: binarySha256 });
  }
}
