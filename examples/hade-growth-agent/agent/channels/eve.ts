import { eveChannel } from "eve/channels/eve";
import { withAuthChallenges, type AuthFn } from "eve/channels/auth";

const apiKeyAuth: AuthFn<Request> = withAuthChallenges((request) => {
  const apiKey = process.env.EVE_API_KEY;
  if (!apiKey || request.headers.get("x-eve-api-key") !== apiKey) return null;
  return {
    attributes: {},
    authenticator: "api-key",
    principalId: "hade-growth-scout-api-key",
    principalType: "user",
  };
}, [{ scheme: "Bearer" }]);

export default eveChannel({ auth: [apiKeyAuth] });
