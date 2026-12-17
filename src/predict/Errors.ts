export class PredictNotDeployedError extends Error {
  public readonly name = "PredictNotDeployedError";
  constructor(chainId: number) {
    super(`The Predict exchange is not deployed on chain ${chainId}. Pass \`addresses\` to override.`);
  }
}

export class InvalidPredictOrderOptionsError extends Error {
  public readonly name = "InvalidPredictOrderOptionsError";
  constructor(message: string) {
    super(message);
  }
}
