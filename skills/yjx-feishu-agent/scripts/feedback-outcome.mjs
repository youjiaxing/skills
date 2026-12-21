export function feedbackOutcome(record) {
  const replyId = record.deliveryVersion === 2 ? record.answerMessageId : record.replyMessageId;
  if (record.codexStatus === 'completed' && replyId) return 'completed';
  if (['failed','interrupted','blocked'].includes(record.codexStatus) || record.feedbackFailure) return 'attention';
  if ((record.codexStatus === 'unconfirmed' || record.status === 'unconfirmed') && record.awaitingResult !== true) {
    return 'attention';
  }
  // T3 still has a delivery lane after completion; native has already finished.
  if (record.codexStatus === 'completed') return record.deliveryVersion === 2 ? 'accepted' : 'attention';
  return 'accepted';
}
