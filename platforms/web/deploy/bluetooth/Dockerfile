FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 && apt-get clean
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY gateway.py .
ENV BT_HOST=0.0.0.0
USER 65534:65534
CMD ["python", "-B", "gateway.py"]
