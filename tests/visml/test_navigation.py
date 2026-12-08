from visml import context_index, episodes
from visml.address import resolve


def test_search_and_resolve_episode(experiment):
    episode = episodes.record_episode(
        "test-project", "r1", step=4, sample_id="question-42", reward=0.7
    )
    found = context_index.search("test-project", "question-42", kinds=["episode"])
    assert found["items"][0]["address"].endswith(episode["id"])
    resolved = resolve(found["items"][0]["address"])
    assert resolved["kind"] == "episode" and resolved["data"]["id"] == episode["id"]
