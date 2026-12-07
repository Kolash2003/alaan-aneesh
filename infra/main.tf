terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.31"
    }
  }
}

provider "aws" {
  region = var.region
}

provider "kubernetes" {
  config_path    = "~/.kube/config"
  config_context = var.kube_context
}

variable "region" {
  type    = string
  default = "me-central-1"
}

variable "kube_context" {
  type    = string
  default = "alaan-prod"
}

variable "environment" {
  type    = string
  default = "prod"
}

# No default on purpose: the old default was not the image that runs in prod.
# Set it to a build that has the worker fix.
variable "image_tag" {
  type        = string
  description = "Image to run. No default: set it to a build that contains the step 4 worker fix."
}

# Before, nothing paged anyone. The new DLQ and message-age alarms page on-call through this.
variable "pagerduty_endpoint" {
  type        = string
  description = "PagerDuty CloudWatch integration URL for the expenses on-call (receipt-worker owners)."
  sensitive   = true
}

# The pod used to start 8 processes (one per machine CPU) and ran out of memory. 2 is enough.
variable "worker_processes" {
  type        = number
  default     = 2
  description = "OCR worker processes per pod. Each holds a full receipt in memory: keep memory limit / processes >= 2Gi."
}

locals {
  # The live deployment is in "receipts", not "expenses".
  namespace = "receipts"
  # Was 300s. Slow receipts took longer than that, so SQS sent them to a second worker.
  # The worker reads the same value (VISIBILITY_TIMEOUT_SECONDS) so the two never differ.
  visibility_timeout_seconds = 900

  tags = {
    service     = "receipt-worker"
    team        = "expenses"
    environment = var.environment
  }
}

# --- queues -----------------------------------------------------------------

resource "aws_sqs_queue" "receipt_processing_dlq" {
  name                      = "receipt-processing-dlq"
  message_retention_seconds = 1209600
  tags                      = local.tags
}

resource "aws_sqs_queue" "receipt_processing" {
  name                       = "receipt-processing"
  visibility_timeout_seconds = local.visibility_timeout_seconds
  message_retention_seconds  = 345600
  receive_wait_time_seconds  = 20

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.receipt_processing_dlq.arn
    maxReceiveCount     = 3
  })

  tags = local.tags
}

resource "aws_sqs_queue_redrive_allow_policy" "receipt_processing_dlq" {
  queue_url = aws_sqs_queue.receipt_processing_dlq.id

  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.receipt_processing.arn]
  })
}

# --- alerting -----------------------------------------------------------------

resource "aws_sns_topic" "receipt_alerts_slack" {
  name = "receipt-alerts-slack"
  tags = local.tags
}

# New topic for alerts that should wake someone up. The old Slack topic stays for the rest.
resource "aws_sns_topic" "receipt_alerts_page" {
  name = "receipt-alerts-page"
  tags = local.tags
}

resource "aws_sns_topic_subscription" "receipt_alerts_page_pagerduty" {
  topic_arn              = aws_sns_topic.receipt_alerts_page.arn
  protocol               = "https"
  endpoint               = var.pagerduty_endpoint
  endpoint_auto_confirms = true
}

# Every message here is a customer receipt stuck on "Processing". In the incident 28 piled up
# and nobody knew for 3 days, because nothing watched this queue. So we page on the first one.
resource "aws_cloudwatch_metric_alarm" "receipt_processing_dlq_not_empty" {
  alarm_name          = "receipt-processing-dlq-not-empty"
  alarm_description   = "Receipts dead-lettered: customers see them stuck on Processing. Runbook: check OOMKilled pods, fix, then redrive the DLQ (messages expire 14 days after upload)."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.receipt_processing_dlq.name
  }

  alarm_actions = [aws_sns_topic.receipt_alerts_page.arn, aws_sns_topic.receipt_alerts_slack.arn]
  ok_actions    = [aws_sns_topic.receipt_alerts_slack.arn]
  tags          = local.tags
}

# Receipts usually wait a few seconds. If one waits over 10 minutes, workers are slow or crashing.
# During the incident the oldest message reached about 1000s.
resource "aws_cloudwatch_metric_alarm" "receipt_processing_oldest_message_age" {
  alarm_name          = "receipt-processing-oldest-message-age"
  alarm_description   = "Oldest receipt waiting over 10 minutes: workers slow, crash-looping or redelivering."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 600
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.receipt_processing.name
  }

  alarm_actions = [aws_sns_topic.receipt_alerts_page.arn, aws_sns_topic.receipt_alerts_slack.arn]
  ok_actions    = [aws_sns_topic.receipt_alerts_slack.arn]
  tags          = local.tags
}

resource "aws_cloudwatch_metric_alarm" "receipt_processing_backlog" {
  alarm_name         = "receipt-processing-backlog"
  alarm_description  = "receipt-processing has a backlog"
  namespace          = "AWS/SQS"
  metric_name        = "ApproximateNumberOfMessagesVisible"
  statistic          = "Maximum"
  period             = 300
  evaluation_periods = 3
  # Was 500, which never fired: the queue never had more than 13 waiting messages.
  threshold           = 100
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.receipt_processing.name
  }

  alarm_actions = [aws_sns_topic.receipt_alerts_slack.arn]
  ok_actions    = [aws_sns_topic.receipt_alerts_slack.arn]
  tags          = local.tags
}

# --- worker -------------------------------------------------------------------

resource "kubernetes_deployment" "receipt_worker" {
  metadata {
    name      = "receipt-worker"
    namespace = local.namespace
    labels = {
      app  = "receipt-worker"
      team = "expenses"
    }
  }

  spec {
    replicas = 4

    # Same rollout settings as the live deployment: add one new pod before removing an old one.
    strategy {
      type = "RollingUpdate"
      rolling_update {
        max_surge       = "1"
        max_unavailable = "0"
      }
    }

    selector {
      match_labels = {
        app = "receipt-worker"
      }
    }

    template {
      metadata {
        labels = {
          app = "receipt-worker"
          # Loki, Grafana and our alerts filter on this label, so it must be here.
          deployment_environment = var.environment
        }
        annotations = {
          "prometheus.io/scrape" = "true"
          "prometheus.io/port"   = "9102"
        }
      }

      spec {
        service_account_name = "receipt-worker"
        # Was 30. On a deploy the worker now finishes the receipt it is on (up to 100s, see
        # SHUTDOWN_TIMEOUT_MS in worker/main.js) before exiting, so it needs a bit more time.
        termination_grace_period_seconds = 120
        node_selector = {
          "node.kubernetes.io/instance-type" = "m7g.2xlarge"
        }

        container {
          name = "receipt-worker"
          # The old account number (123456789012) was a placeholder. This is the real ECR account.
          image = "384920176451.dkr.ecr.me-central-1.amazonaws.com/receipt-worker:${var.image_tag}"
          # "command" like live: "args" would be passed to the image's entrypoint.
          # Check the image has worker/main.js before applying (live runs src/main.js).
          command = ["node", "worker/main.js"]

          env {
            name  = "QUEUE_URL"
            value = aws_sqs_queue.receipt_processing.url
          }
          env {
            # The prod code reads SQS_QUEUE_URL. Keep QUEUE_URL above too, for the repo code.
            name  = "SQS_QUEUE_URL"
            value = aws_sqs_queue.receipt_processing.url
          }
          env {
            # This was missing, so a Terraform deploy would have had no database.
            name = "DATABASE_URL"
            value_from {
              secret_key_ref {
                name = "receipt-worker-db"
                key  = "url"
              }
            }
          }
          env {
            # Tells the worker how many processes to start, instead of guessing from the machine.
            name  = "WORKER_PROCESSES"
            value = tostring(var.worker_processes)
          }
          env {
            # Same number as the queue timeout, so the worker asks SQS for more time before it runs out.
            name  = "VISIBILITY_TIMEOUT_SECONDS"
            value = tostring(local.visibility_timeout_seconds)
          }
          env {
            name  = "AWS_REGION"
            value = var.region
          }
          env {
            name  = "LOG_LEVEL"
            value = "INFO"
          }
          env {
            name  = "DEPLOYMENT_ENVIRONMENT"
            value = var.environment
          }

          port {
            name           = "metrics"
            container_port = 9102
          }

          resources {
            # Was 1Gi request / 2Gi limit, and pods were OOM-killed 92 times.
            # Now 2 processes share 4Gi, about 2Gi each. Request = limit, so the node
            # always has this memory set aside for the pod.
            requests = {
              cpu    = "2"
              memory = "4Gi"
            }
            limits = {
              cpu    = "2"
              memory = "4Gi"
            }
          }

          # Copied from the live deployment. worker/main.js now answers /healthz on 9102.
          liveness_probe {
            http_get {
              path = "/healthz"
              port = 9102
            }
            period_seconds    = 30
            failure_threshold = 3
          }
        }
      }
    }
  }
}
