.PHONY: check test browser
check:
	python3 -m ruff check backend scripts tests
	python3 -m ruff format --check backend scripts tests
	python3 -m pytest -q tests --cov=backend --cov-report=term-missing --cov-fail-under=65
	npm run check

test:
	python3 -m pytest -q tests
	npm test

browser:
	npm run test:browser
