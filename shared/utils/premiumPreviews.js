/**
 * OmniBots Premium Preview Catalog & Metadata
 * Read-only architectural showcase routes linking power users to Aim Setu (https://bot.aimsetu.com).
 */

const PREMIUM_PREVIEWS = {
  'ai-assistant': {
    slug: 'ai-assistant',
    title: 'AI Assistant & Smart Commands',
    subtitle: 'Conversational server Q&A, smart slash-command triage, and automated thread summaries powered by Aim Setu.',
    badge: 'Soon',
    icon: 'bot',
    highlights: [
      'Natural-language Q&A commands and channel-aware thread summarization for members',
      'Configurable role permissions, cooldowns, and server-safe content moderation filters',
      'Knowledge-base grounding from your community FAQ and documentation channels',
      'Coming soon to OmniBots Premium — use live AI features right now on Aim Setu'
    ]
  },
  'visual-card-studio': {
    slug: 'visual-card-studio',
    title: 'Visual Card Studio',
    subtitle: 'Drag-and-drop canvas designer for custom Welcome, Farewell, Giveaway, and Invite PNG cards.',
    badge: 'Soon',
    icon: 'image',
    highlights: [
      'Layer-based typography, custom backgrounds, avatar frames, and gradient overlays',
      'Live per-server dynamic token preview ({user.name}, {inviter.tag}, {member.count})',
      'Instant high-DPI PNG rendering for Welcome, Farewell, Giveaways, and Rank Cards',
      'Reusable preset templates synced across all bots in your fleet'
    ]
  },
  'staff-auto-promotion': {
    slug: 'staff-auto-promotion',
    title: 'Staff Auto-Promotion Engine',
    subtitle: 'Rule-based staff progression driven by verified shift hours, resolved tickets, and tenure.',
    badge: 'Soon',
    icon: 'trending-up',
    highlights: [
      'Threshold rules combining logged shift minutes, tickets closed, and infraction-free days',
      'Automatic Discord hierarchy role upgrades with manager approval gate option',
      'Scheduled weekly staff performance digest posted directly to leadership channels',
      'Complete audit trail integrated with Staff Roster and Leave of Absence status'
    ]
  },
  'server-snapshots': {
    slug: 'server-snapshots',
    title: 'Server Snapshots & 1-Click Rollback',
    subtitle: 'Automated daily backups of channels, permission overwrites, and role trees with visual diffs.',
    badge: 'Soon',
    icon: 'history',
    highlights: [
      'Scheduled zero-downtime snapshots of roles, channels, categories, and permission matrices',
      'Line-by-line visual diff inspector showing exact permission or channel changes between snapshots',
      'Selective restore or 1-click full server structure rollback after raid or misconfiguration',
      'Encrypted off-site JSON snapshot archive retention'
    ]
  },
  'ticket-faq-deflector': {
    slug: 'ticket-faq-deflector',
    title: 'Ticket-to-FAQ Auto-Deflector',
    subtitle: 'Instant pre-ticket knowledge base matching that resolves repeat support questions automatically.',
    badge: 'Soon',
    icon: 'sparkles',
    highlights: [
      'Indexes solved ticket transcripts and curated server FAQs into an instant answer matcher',
      'Presents relevant solutions before opening a private ticket channel, reducing queue load',
      'One-click "Mark as Resolved" metrics or seamless escalation to human support agents',
      'Tracks deflection rate and top recurring community topics over time'
    ]
  },
  'invite-retention': {
    slug: 'invite-retention',
    title: 'Server Health & 7-Day Invite Retention',
    subtitle: 'Dead channel and unused role cleaner paired with true 7-day member retention invite audits.',
    badge: 'Soon',
    icon: 'activity',
    highlights: [
      'Identifies inactive text/voice channels, orphaned permission overwrites, and zero-member roles',
      'Measures real 7-day and 30-day invite retention instead of raw join volume',
      'Flags suspicious invite cycling and low-retention referral sources automatically',
      'Interactive cleanup checklist to prune stale server clutter safely'
    ]
  }
};

module.exports = {
  PREMIUM_PREVIEWS,
  PREMIUM_PREVIEW_LIST: Object.values(PREMIUM_PREVIEWS)
};
