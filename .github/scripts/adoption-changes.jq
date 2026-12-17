# Input: `pulumi preview --json`. Output: the planned changes that adopting
# SST's state does not make, so [] is a pass.
# - A preview with no change passes, because a deploy of it does nothing.
# - Pulumi leaves most unchanged resources out of .steps, so .changeSummary
#   shows that the preview covered the stack.

def resourceName: .urn | split("::")[-1];
def resourceType: .urn | split("::")[2] | split("$")[-1];
def authorizerNamePrefix: "VaultCortexApiAuthorizerBearerauthHandler";

# The resources the adoption updates, with the properties it may change. Pulumi
# uploads the authorizer's code itself, where SST kept it in S3, and the SST_*
# variables were SST's own.
def updates: {
  (authorizerNamePrefix + "Role"): {
    type: "aws:iam/role:Role",
    properties: ["assumeRolePolicy"]
  },
  (authorizerNamePrefix + "Function"): {
    type: "aws:lambda/function:Function",
    properties: [
      "code", "lastModified", "loggingConfig", "s3Bucket", "s3Key",
      "environment.variables.SST_KEY",
      "environment.variables.SST_KEY_FILE",
      "environment.variables.SST_RESOURCE_App"
    ]
  }
};

# SST's own objects, which the program does not declare.
def leftovers: [
  authorizerNamePrefix + "Code", authorizerNamePrefix + "Sourcemap0", "LambdaEncryptionKey"
];

# The trust policy decides who can use the role, so its new content is checked
# too. IAM takes Action as one string or a list, so it is compared as a list.
def trustsOnlyLambda:
  (.newState.inputs.assumeRolePolicy | fromjson
    | [.Statement[] | del(.Sid) | .Action |= ([.] | flatten)])
  == [{
    Effect: "Allow",
    Principal: {Service: "lambda.amazonaws.com"},
    Action: ["sts:AssumeRole"]
  }];

def isExpected:
  if .op == "same" then true
  elif .op == "delete" then
    (resourceType | startswith("sst:")) or (resourceName | IN(leftovers[]))
  elif .op == "update" then
    updates[resourceName] as $update
    | ((.detailedDiff // {}) | keys) as $changed
    | $update != null and $update.type == resourceType
      and ($changed | length) > 0 and ($changed - $update.properties) == []
      and (if resourceType == "aws:iam/role:Role" then trustsOnlyLambda else true end)
  else false end;

# Names each refused change by resource and property, never by value: a preview
# holds addresses and secrets, and a public repo's job log is public.
[
  (if (.changeSummary.same // 0) > 0 then empty
   else "the preview covers no existing resource" end),
  # Checked beside the steps, so an operation the steps leave out still stops the
  # deploy.
  (if ((.changeSummary // {} | keys) - ["delete", "same", "update"]) == [] then empty
   else "it plans: " + (.changeSummary | keys | join(", ")) end),
  (.steps[]? | select(isExpected | not)
   | "\(.op) \(resourceType) \(resourceName) \((.detailedDiff // {}) | keys | join(", "))")
]
