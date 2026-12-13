"""Vis-ML extensions to the pinned Trackio backend.

Importing this package does not start a service or an agent process.
"""

from visml.observability import (
    EpisodeWriter,
    log_episode,
    log_episodes,
    replay_episode_spool,
)

__all__ = ["EpisodeWriter", "log_episode", "log_episodes", "replay_episode_spool"]

__version__ = "0.1.0"
