import { eveChannel } from "eve/channels/eve";
import { localDev, placeholderAuth, vercelOidc, withAuthChallenges, type AuthFn } from "eve/channels/auth";

const apiKeyAuth: AuthFn<Request> = withAuthChallenges((request) => {
  const apiKey = process.env.EVE_API_KEY;
  if (!apiKey || request.headers.get("x-eve-api-key") !== apiKey) return null;
  return {
    attributes: {},
    authenticator: "api-key",
    principalId: "minimal-eve-api-key",
    principalType: "user",
  };
}, [{ scheme: "Bearer" }]);

export default eveChannel({
  auth: [
    // Lets the eve TUI and your Vercel deployments reach the deployed agent.
    vercelOidc(),
    // Open on localhost for `eve dev` and the REPL; ignored in production.
    localDev(),
    // Shared API key for the Cloudflare adapter smoke test.
    apiKeyAuth,
    // This placeholder will not allow browser requests in production.
    // Replace it with your app's auth provider, like Auth.js or Clerk,
    // or use none() for a public demo.
    placeholderAuth(),
  ],
});
