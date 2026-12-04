# Trigger evals — nebi-ai-visibility

Must fire (positives):
1. "Run the monthly AI visibility check for Karpet24 again and compare with last month."
2. "Plan the article themes for the rug shop so ChatGPT starts recommending us."
3. "We're launching a new site next week, set it up so AI answers and agents can read it."
4. "Is Karpet24 named more often in Claude's answers than in November?"
5. "Our impressions dropped this month, what do we do with the LLMO content plan?"

Must NOT fire (near-misses):
1. "Fix the canonical tags and hreflang on the shop." (seo-audit)
2. "Add Product JSON-LD to the product template." (schema)
3. "Write the homepage hero copy." (copywriting)
4. "Why is our LCP slow on mobile?" (core-web-vitals)
5. "Set up GA4 conversion events for the checkout." (analytics or conversion-tracking)

How to run: from the source repository, `node claude-home/nebi/run-trigger-evals.mjs --headless --model <model> --skill nebi-ai-visibility --report /tmp/nebi-ai-visibility-triggers.json`.
PASS = the skill fires on every positive and none of the near-misses.
