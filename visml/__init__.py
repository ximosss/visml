"""Vis-ML extensions to the Trackio backend.

Importing this package does not start a background service.
"""

from visml.observability import (
    EpisodeWriter,
    log_episode,
    log_episodes,
    replay_episode_spool,
)

__all__ = ["EpisodeWriter", "log_episode", "log_episodes", "replay_episode_spool"]
