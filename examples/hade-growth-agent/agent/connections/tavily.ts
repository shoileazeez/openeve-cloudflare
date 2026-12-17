import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://mcp.tavily.com/mcp/",
  description: "Search, extract, and crawl public websites for current Ethiopian business research and source verification.",
  auth: {
    principalType: "app",
    getToken: async () => {
      const token = process.env.TAVILY_API_KEY;
      if (!token) throw new Error("TAVILY_API_KEY is required to use the Tavily MCP connection.");
      return { token };
    },
  },
});
