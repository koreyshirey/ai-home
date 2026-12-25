# The AI Home agent in a container, for running hub and agent on one server
# (deploy/docker-compose.yml). Sessions run in here: their tools are this
# image's tools, their files live on the home volume. To let sessions use a
# machine's own tools and files instead, run the agent on that machine
# (docs/INSTALL.md "The agent").
FROM node:20-bookworm-slim

# git and ssh for repos, build tools for node-pty (terminal pane, Claude sign-in),
# ripgrep and the usual shell kit sessions expect.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git openssh-client ca-certificates curl procps less ripgrep jq \
      build-essential python3 \
    && rm -rf /var/lib/apt/lists/*

# Claude Code CLI (sign-in and status checks; the SDK brings its own runtime).
# Codex comes bundled with the agent's dependencies.
RUN npm install -g @anthropic-ai/claude-code@2.1.357 && npm cache clean --force

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY . .

# The node user (uid 1000). Its home is a volume: logins (~/.claude, ~/.codex),
# Settings state and ~/projects survive rebuilds.
RUN mkdir -p /home/node/projects && chown -R node:node /home/node /app
USER node
ENV HOME=/home/node SHELL=/bin/bash AIHOME_SESSION_CWD=/home/node/projects
CMD ["node", "agent.mjs"]
