# Input: `pulumi preview --json`. Output: the planned changes that adopting
# SST's state does not make, so [] is a pass.
# - A preview with no change passes, because a deploy of it does nothing.
# - Pulumi leaves most unchanged resources out of .steps, so .changeSummary
#   shows that the preview covered the stack.

def name: .urn | split("::")[-1];
def type: .urn | split("::")[2] | split("$")[-1];
def authorizerFunction: "VaultCortexApiAuthorizerBearerauthHandler";

# The resources the adoption updates, with the properties it may change.
def updates: {
  (authorizerFunction + "Role"): {
    type: "aws:iam/role:Role",
    properties: ["assumeRolePolicy"]
  },
  (authorizerFunction + "Function"): {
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
  authorizerFunction + "Code", authorizerFunction + "Sourcemap0", "LambdaEncryptionKey"
];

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
    (type | startswith("sst:")) or (name as $name | leftovers | index($name) != null)
  elif .op == "update" then
    updates[name] as $update
    | ((.detailedDiff // {}) | keys) as $changed
    | $update != null and $update.type == type
      and ($changed | length) > 0 and ($changed - $update.properties) == []
      and (if type == "aws:iam/role:Role" then trustsOnlyLambda else true end)
  else false end;

# Names each refused change by resource and property, never by value: a preview
# holds addresses and secrets, and a public repo's job log is public.
[
  (if (.changeSummary.same // 0) > 0 then empty
   else "the preview covers no existing resource" end),
  (if ((.changeSummary // {} | keys) - ["delete", "same", "update"]) == [] then empty
   else "it plans: " + (.changeSummary | keys | join(", ")) end),
  (.steps[]? | select(isExpected | not)
   | "\(.op) \(type) \(name) \((.detailedDiff // {}) | keys | join(", "))")
]
